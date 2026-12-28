import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { hashedKey } from "../testing/keys.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { ALL_ISSUES, IN_UTC } from "../testing/visibility.ts";
import { issueDetail, searchIssues } from "./issue-search.ts";
import {
  call,
  callEvents,
  decodeEvents,
  decodeIssue,
  exception,
  field,
  found,
  KEY,
  query,
  queryIssue,
  queryIssues,
  sinkLayer,
  write,
} from "./issues.test-support.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const daysAgo = (days: number) =>
  `${new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 19)}Z`;

const scansFrom = (days: number) =>
  `timestamp >= CAST('${daysAgo(days).slice(0, 10)}T00:00:00.000000Z' AS TIMESTAMP)`;
const scansUntil = (days: number) =>
  `timestamp < CAST('${daysAgo(days).slice(0, 10)}T00:00:00.000000Z' AS TIMESTAMP)`;

const list = (from?: string) =>
  Effect.map(
    queryIssues({ dateRange: from === undefined ? {} : { date_from: from } }),
    ({ body }) =>
      found(body).map(({ description, occurrences }) => [
        description,
        occurrences,
      ]),
  );

const idOf = (description: string) =>
  Effect.map(
    query<{ id: string }>(
      `select id::text as id from error_issues where description = '${description}'`,
    ),
    (rows) => rows[0]?.id ?? "",
  );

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

const seed = Effect.gen(function* () {
  const first = daysAgo(40);
  const last = daysAgo(1);
  yield* write([
    exception("load", "ongoing", first),
    exception("load", "ongoing later", daysAgo(20)),
    exception("load", "ongoing latest", last),
    exception("save", "stopped", daysAgo(25)),
    exception("save", "stopped later", daysAgo(20)),
  ]);
  return { first, last };
});

layer(Layer.mergeAll(sinkLayer, adminLayer, testApp), {
  excludeTestServices: true,
})("the date range of error tracking issues", (it) => {
  it.effect(
    "is the last 7 days unless dateRange says otherwise, for the issues and their occurrences",
    () =>
      Effect.gen(function* test() {
        const { first, last } = yield* seed;
        const week = yield* queryIssues({ dateRange: { date_from: "-7d" } });
        expect(found(week.body)).toMatchObject([
          {
            description: "ongoing",
            occurrences: 1,
            first_seen: first,
            last_seen: last,
          },
        ]);
        expect(week.reads).toHaveLength(1);
        for (const read of week.reads) {
          expect(read).toContain(scansFrom(7));
        }
        expect(yield* list("-30d")).toEqual([
          ["ongoing", 2],
          ["stopped", 2],
        ]);
        expect(yield* list("all")).toEqual([
          ["ongoing", 3],
          ["stopped", 2],
        ]);
        expect(yield* list()).toEqual([["ongoing", 1]]);
      }),
  );

  it.effect(
    "leaves out events dated ahead of now, in order and in events",
    () =>
      Effect.gen(function* test() {
        yield* write([
          exception("load", "ahead", daysAgo(3)),
          exception("load", "ahead later", daysAgo(-0.5)),
          exception("save", "recent", daysAgo(1)),
        ]);
        const page = yield* queryIssues({
          dateRange: { date_from: "-7d" },
          limit: 1,
        });
        expect(page.body).toMatchObject({
          results: [{ description: "recent" }],
          hasMore: true,
        });
        const events = yield* callEvents(yield* idOf("ahead"), {
          after: "-7dStart",
        });
        expect(decodeEvents(events.body).results).toHaveLength(1);
      }),
  );

  it.effect("starts at midnight when no start is sent", () =>
    Effect.gen(function* test() {
      const midnight = `${daysAgo(7).slice(0, 10)}T00:00:00Z`;
      yield* write([exception("load", "at midnight", midnight)]);
      expect(yield* list()).toEqual([["at midnight", 1]]);
    }),
  );

  it.effect(
    "applies to one issue and its events, with a read for each part",
    () =>
      Effect.gen(function* test() {
        const { first, last } = yield* seed;
        const id = yield* idOf("ongoing");
        const issue = yield* queryIssue(id, {
          dateRange: { date_from: "-7d" },
        });
        expect(issue.body).toMatchObject({
          impact: { occurrences: 1 },
          first_seen: first,
          last_seen: last,
        });
        expect(issue.reads).toHaveLength(2);
        const events = yield* callEvents(id, { after: "-7d" });
        expect(
          decodeEvents(events.body).results.map(([event]) => event.timestamp),
        ).toEqual([last]);
        expect(events.reads).toHaveLength(1);
        for (const read of [...issue.reads, ...events.reads]) {
          expect(read).toContain(scansFrom(7));
        }
        const month = yield* queryIssue(id, {
          dateRange: { date_from: "-30d" },
        });
        expect(month.body).toMatchObject({ impact: { occurrences: 2 } });
        const monthEvents = yield* callEvents(id, { after: "-30d" });
        expect(decodeEvents(monthEvents.body).results).toHaveLength(2);
      }),
  );

  it.effect(
    "opens an issue that stopped before the range with no occurrences, and its last events around when it was last seen",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        const id = yield* idOf("stopped");
        const issue = yield* queryIssue(id, { dateRange: {} });
        expect(issue).toMatchObject({
          status: 200,
          body: { description: "stopped", impact: {} },
          reads: [],
        });
        const { last_seen: lastSeen } = Schema.decodeUnknownSync(
          Schema.Struct({ last_seen: Schema.String }),
        )(issue.body);
        const none = yield* callEvents(id, { after: "-7d" });
        expect(decodeEvents(none.body).results).toEqual([]);
        const events = yield* callEvents(id, {
          after: new Date(Date.parse(lastSeen) - HOUR_MS).toISOString(),
          before: new Date(Date.parse(lastSeen) + HOUR_MS).toISOString(),
        });
        expect(
          decodeEvents(events.body).results.map(([event]) => event.properties),
        ).toMatchObject([{ $exception_values: ["stopped later"] }]);
        expect(events.reads).toHaveLength(1);
        expect(events.reads[0]).not.toContain(scansFrom(7));
        expect(
          [19, 18].some((days) =>
            events.reads.join().includes(scansUntil(days)),
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "shows a kept event's message once the first one is past the retention limit, unless someone wrote it",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        const ongoing = yield* idOf("ongoing");
        const stopped = yield* idOf("stopped");
        yield* query("update projects set event_retention_days = 22");
        expect(yield* list()).toEqual([["ongoing latest", 1]]);
        expect(yield* list("all")).toEqual([
          ["ongoing later", 2],
          ["stopped later", 1],
        ]);
        for (const [id, description] of [
          [ongoing, "ongoing latest"],
          [stopped, "stopped later"],
        ] as const) {
          const page = yield* call(`/${id}/`);
          expect(decodeIssue(page.body)).toMatchObject({ description });
          expect(
            yield* withIssueArchive(
              issueDetail(IN_UTC, id, { date_from: "-7d" }),
            ),
          ).toMatchObject({ description });
        }
        const searched = yield* withIssueArchive(
          searchIssues(IN_UTC, ALL_ISSUES),
        );
        expect(
          new Set(searched.results.map(({ description }) => description)),
        ).toEqual(new Set(["ongoing later", "stopped later"]));
        yield* query(
          "update error_issues set description = 'typed', description_edited = true",
        );
        expect(yield* list()).toEqual([["typed", 1]]);
      }),
  );

  it.effect("counts and lists the same events of the first day", () =>
    Effect.gen(function* test() {
      yield* seed;
      yield* write([
        exception(
          "load",
          "ongoing early",
          `${daysAgo(7).slice(0, 10)}T00:00:00Z`,
        ),
      ]);
      const id = yield* idOf("ongoing");
      const listed = (after: string) =>
        Effect.map(
          callEvents(id, { after }),
          ({ body }) => decodeEvents(body).results.length,
        );
      const counted = (dateRange?: { readonly date_from: string }) =>
        Effect.map(queryIssue(id, { dateRange }), ({ body }) =>
          field(field(body, "impact"), "occurrences"),
        );
      expect(yield* listed("-7dStart")).toBe(2);
      expect(yield* counted()).toBe(2);
      expect(yield* counted({ date_from: "-7d" })).toBe(2);
    }),
  );

  it.effect("costs no lake read when a titled issue is updated", () =>
    Effect.gen(function* test() {
      yield* seed;
      const id = yield* idOf("ongoing");
      const updated = yield* call(`/${id}/`, {
        method: "PATCH",
        body: { status: "resolved" },
      });
      expect(decodeIssue(updated.body)).toMatchObject({
        status: "resolved",
      });
      expect(updated.reads).toEqual([]);
    }),
  );

  it.effect("starts at midnight in the project's timezone", () =>
    Effect.gen(function* test() {
      yield* query(
        `update projects set settings = settings || '{"timezone": "Asia/Kolkata"}'`,
      );
      const KOLKATA_MS = 5.5 * 3_600_000;
      const today = new Date(Date.now() + KOLKATA_MS)
        .toISOString()
        .slice(0, 10);
      const start = Date.parse(today) - KOLKATA_MS - 7 * 86_400_000;
      const minute = (offset: number) =>
        new Date(start + offset * 60_000).toISOString();
      yield* write([
        exception("kept", "kept", minute(1)),
        exception("cut", "cut", minute(-1)),
      ]);
      expect(yield* list("-7d")).toEqual([["kept", 1]]);
    }),
  );
});
