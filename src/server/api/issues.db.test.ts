import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import {
  sentRows,
  sentProperties,
  resetSentRows,
} from "../testing/projected-stream.ts";
import {
  call,
  callEvents,
  decodeEvents,
  decodeIssue,
  decodeList,
  exception,
  field,
  KEY,
  listIssues,
  onlyIssue,
  query,
  queryIssue,
  queryIssues,
  seedExtraIssues,
  sinkLayer,
  write,
} from "./issues.test-support.ts";

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, error_issues, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.mergeAll(sinkLayer, adminLayer, testApp), {
  excludeTestServices: true,
})("error tracking issues", (it) => {
  it.effect("keeps a raw frame without a platform out of issue counts", () =>
    Effect.gen(function* test() {
      const bad = {
        ...exception("load"),
        properties: {
          $exception_issue_id: "submitted",
          $exception_fingerprint_record: ["submitted"],
          $exception_list: [
            {
              type: "TypeError",
              value: "boom",
              stacktrace: {
                type: "raw",
                frames: [
                  { filename: "app.js", function: "load", in_app: true },
                ],
              },
            },
          ],
        },
      };
      yield* write([bad, exception("load")]);
      expect(sentRows).toHaveLength(2);
      expect(sentRows[0]?.fingerprint).toBeNull();
      const props = sentProperties(sentRows[0]?.properties);
      expect(props).not.toHaveProperty("$exception_issue_id");
      expect(props).not.toHaveProperty("$exception_fingerprint_record");
      expect(sentProperties(sentRows[0]?.properties)).toMatchObject({
        $cymbal_errors: ["missing field `platform`"],
      });
      expect(sentRows[1]?.fingerprint).toEqual(expect.any(String));
      expect((yield* listIssues()).map((issue) => issue.occurrences)).toEqual([
        1,
      ]);
    }),
  );

  it.effect("groups exceptions with the same stack into one issue", () =>
    Effect.gen(function* test() {
      yield* write([
        exception("load", "id 1 failed"),
        exception("load", "id 2 failed", "2026-12-07T13:00:00Z"),
        exception("save"),
      ]);
      const issues = yield* listIssues();
      expect(issues.map((issue) => issue.occurrences)).toEqual([2, 1]);
      expect(issues[0]).toMatchObject({
        name: "TypeError",
        description: "id 1 failed",
        status: "active",
        first_seen: "2026-12-07T12:00:00Z",
        last_seen: "2026-12-07T13:00:00Z",
      });
    }),
  );

  it.effect("links each exception event to its issue", () =>
    Effect.gen(function* test() {
      yield* write([exception("load")]);
      const issue = yield* onlyIssue;
      const rows = yield* query(
        "select id::text as id,fingerprint from error_issues",
      );
      expect(rows).toEqual([
        { id: issue.id, fingerprint: sentRows[0]?.fingerprint },
      ]);
    }),
  );

  it.effect("stores cymbal's flat exception fields on the event", () =>
    Effect.gen(function* test() {
      yield* write([exception("load")]);
      const rows = sentRows.map((row) => ({
        properties: sentProperties(row.properties),
      }));
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            properties: Schema.Record(Schema.String, Schema.Unknown),
          }),
        ),
      )(rows);
      const stored = decoded.at(0)?.properties;
      expect(stored).toMatchObject({
        $exception_types: ["TypeError"],
        $exception_values: ["boom"],
        $exception_sources: [],
        $exception_functions: ["load"],
        $exception_handled: false,
        $exception_fingerprint_record: [
          { type: "exception", id: null, pieces: ["Exception Type"] },
          {
            type: "frame",
            pieces: ["Resolved function name"],
          },
        ],
      });
      expect(sentRows[0]?.fingerprint).toEqual(expect.any(String));
      expect(stored).not.toHaveProperty("$exception_issue_id");
    }),
  );

  it.effect("counts a retried batch once", () =>
    Effect.gen(function* test() {
      const batch = [exception("load"), exception("load")];
      yield* write(batch);
      yield* write(batch);
      expect((yield* listIssues()).map((issue) => issue.occurrences)).toEqual([
        2,
      ]);
    }),
  );

  it.effect(
    "opens no issue for an exception whose event id is already stored",
    () =>
      Effect.gen(function* test() {
        const first = exception("load");
        yield* write([first]);
        yield* write([
          {
            ...exception("save"),
            uuid: first.uuid,
            receivedAt: "2026-12-07T12:00:01Z",
          },
        ]);
        expect((yield* listIssues()).map((issue) => issue.occurrences)).toEqual(
          [1],
        );
      }),
  );

  it.effect(
    "lists 20,000 issues with the same lake reads as any page",
    () =>
      Effect.gen(function* test() {
        yield* seedExtraIssues(20_000);
        const first = yield* call("/?limit=2");
        const last = yield* call("/?limit=2&offset=19999");
        expect(last.body).toMatchObject({ count: 20_001, next: null });
        expect(decodeList(last.body).results).toHaveLength(2);
        expect([first.reads.length, last.reads.length]).toEqual([1, 1]);
        const newest = yield* queryIssues({ limit: 2 });
        const oldest = yield* queryIssues({ limit: 2, offset: 19_999 });
        const resolved = yield* queryIssues({ status: "resolved" });
        expect(
          [newest, oldest, resolved].map(({ body }) => body),
        ).toMatchObject([
          { hasMore: true, nextOffset: 2, results: [{}, {}] },
          { hasMore: false, results: [{}, {}] },
          { hasMore: false, results: [] },
        ]);
        expect(
          [newest, oldest, resolved].map(({ reads }) => reads.length),
        ).toEqual([2, 2, 0]);
      }),
    60_000,
  );

  it.effect(
    "counts issues inside retention and keeps erased ones on the page",
    () =>
      Effect.gen(function* test() {
        yield* seedExtraIssues(5000);
        yield* query(`insert into error_issues (project_id, fingerprint, first_seen, last_seen) values
            (1, 'erased', now(), now()),
            (1, 'expired', now() - interval '3000 days', now() - interval '3000 days')`);
        const first = yield* call("/?limit=2");
        expect(first.body).toMatchObject({
          count: 5002,
          previous: null,
        });
        expect(decodeList(first.body).results).toHaveLength(2);
        expect(String(field(first.body, "next"))).toContain("offset=2");
        const last = yield* call("/?limit=2&offset=5000");
        expect(last.body).toMatchObject({ count: 5002, next: null });
        expect(decodeList(last.body).results).toHaveLength(2);
      }),
    30_000,
  );

  it.effect("counts every issue, not just the page it returns", () =>
    Effect.gen(function* test() {
      yield* write([
        exception("load", "a", "2026-12-07T12:00:00Z"),
        exception("save", "b", "2026-12-07T13:00:00Z"),
        exception("send", "c", "2026-12-07T14:00:00Z"),
      ]);
      const page = yield* call("/?limit=2");
      expect(page.body).toMatchObject({
        count: 3,
        previous: null,
      });
      expect(decodeList(page.body).results).toHaveLength(2);
      expect(String(field(page.body, "next"))).toContain("offset=2");
      const last = yield* call("/?limit=2&offset=2");
      expect(last.body).toMatchObject({ count: 3, next: null });
      expect(decodeList(last.body).results).toHaveLength(1);
      expect(yield* listIssues({ limit: 2, offset: 2 })).toHaveLength(1);
      expect(yield* listIssues({ status: "resolved" })).toEqual([]);
    }),
  );

  it.effect("resolves, filters by status, and reopens on a new exception", () =>
    Effect.gen(function* test() {
      const first = exception("load");
      yield* write([first]);
      const issue = yield* onlyIssue;
      const { id } = issue;
      const resolved = yield* call(`/${id}/`, {
        method: "PATCH",
        body: { status: "resolved" },
      });
      expect(resolved.status).toBe(200);
      expect(decodeIssue(resolved.body).resolved_at).not.toBeNull();
      expect(yield* listIssues({ status: "active" })).toEqual([]);

      yield* write([first]);
      expect(decodeIssue((yield* call(`/${id}/`)).body).status).toBe(
        "resolved",
      );

      yield* write([exception("load", "again", "2026-12-07T14:00:00Z")]);
      expect(decodeIssue((yield* call(`/${id}/`)).body)).toMatchObject({
        status: "active",
        resolved_at: null,
      });
      expect((yield* queryIssue(id)).body).toMatchObject({
        status: "active",
        impact: { occurrences: 2 },
      });
    }),
  );

  it.effect("pages an issue's events by limit and offset", () =>
    Effect.gen(function* test() {
      yield* write([
        exception("load", "one", "2026-12-07T12:00:00Z"),
        exception("load", "two", "2026-12-07T13:00:00Z"),
        exception("load", "three", "2026-12-07T14:00:00Z"),
      ]);
      const { id } = yield* onlyIssue;
      const page = (offset: number) =>
        Effect.map(callEvents(id, { limit: 2, offset }), ({ body }) => {
          const { hasMore, results } = decodeEvents(body);
          return [hasMore, results.map(([event]) => event.timestamp)];
        });
      expect(yield* page(0)).toEqual([
        true,
        ["2026-12-07T14:00:00Z", "2026-12-07T13:00:00Z"],
      ]);
      expect(yield* page(2)).toEqual([false, ["2026-12-07T12:00:00Z"]]);
    }),
  );

  it.effect("refuses issue events it can't answer", () =>
    Effect.gen(function* test() {
      yield* write([exception("load")]);
      const { id } = yield* onlyIssue;
      const missing = crypto.randomUUID();
      expect((yield* callEvents(missing)).status).toBe(404);
      expect((yield* callEvents("not-a-uuid")).status).toBe(404);
      expect(
        yield* callEvents(id, { where: [`issue_id = toUUID('${missing}')`] }),
      ).toMatchObject({ status: 400, body: { attr: "where" }, reads: [] });
      expect((yield* callEvents(id, { where: [] })).status).toBe(400);
      expect((yield* callEvents(id, { limit: 1001 })).status).toBe(400);
    }),
  );

  it.effect("lists folded issues while Basin is ahead of the fold", () =>
    Effect.gen(function* test() {
      yield* write([exception("load")]);
      const folded = sentRows[0];
      if (folded === undefined) {
        throw new Error("no row");
      }
      sentRows.push({
        ...structuredClone(folded),
        uuid: "0193f6d2-7c1e-7000-8000-ffffffffffff",
        fingerprint: "published-not-folded",
        timestamp: "2026-12-07T14:00:00.000000Z",
      });
      const pending = yield* call("/");
      expect(pending.status).toBe(200);
      expect(field(pending.body, "count")).toBe(1);
      const issue = yield* onlyIssue;
      expect(issue).toMatchObject({ occurrences: 1 });
      expect((yield* call(`/${issue.id}/`)).status).toBe(200);
      yield* query(
        `insert into error_issues (project_id, fingerprint, first_seen, last_seen)
           values (1, 'published-not-folded', '2026-12-07T14:00:00Z', '2026-12-07T14:00:00Z')`,
      );
      const caughtUp = yield* call("/");
      expect(caughtUp.status).toBe(200);
      expect(field(caughtUp.body, "count")).toBe(2);
      expect((yield* listIssues())[0]).toMatchObject({
        occurrences: 1,
        last_seen: "2026-12-07T14:00:00Z",
      });
    }),
  );

  it.effect("404s unknown ids and 400s bad statuses", () =>
    Effect.gen(function* test() {
      yield* write([exception("load")]);
      const issue = yield* onlyIssue;
      expect((yield* call("/not-a-uuid/")).status).toBe(404);
      expect(
        (yield* call("/00000000-0000-4000-8000-000000000000/")).status,
      ).toBe(404);
      expect(
        (yield* call(`/${issue.id}/`, {
          method: "PATCH",
          body: { status: "archived" },
        })).status,
      ).toBe(400);
      expect(
        (yield* call(`/${issue.id}/`, {
          method: "PATCH",
          body: { status: null },
        })).status,
      ).toBe(400);
    }),
  );
});
