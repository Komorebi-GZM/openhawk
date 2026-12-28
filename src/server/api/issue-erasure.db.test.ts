import { beforeEach, expect, layer } from "@effect/vitest";
import { Deferred, Effect, Layer } from "effect";

import { EventQuery, QueryResultTooLarge } from "../storage/event-query.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import { visibleIssues } from "../testing/erased-issues.ts";
import {
  archiveQuery,
  issueArchive,
  withIssueArchive,
} from "../testing/issue-archive.ts";
import {
  ANON,
  call as request,
  count,
  event,
  personIdOf,
  query,
  resetPersons,
  sinkLayer,
  write,
} from "../testing/persons-fixture.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { truncatedText } from "./issue-event-fields.ts";

const call = (...args: Parameters<typeof request>) =>
  withIssueArchive(request(...args), (sql) =>
    dataFusionForSqlite(hawkqlSyntax(sql)),
  );

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();

const crash = (distinctId: string, message: string, at: string) => ({
  ...event("$exception", distinctId, {
    $exception_list: [{ type: "Error", value: message }],
    $exception_fingerprint: message === "solo" ? "solo" : "shared",
  }),
  timestamp: at,
  receivedAt: at,
});

const longStack = (hours: number) => ({
  ...event("$exception", "user-1", {
    $exception_fingerprint: `long-${String(hours)}`,
    $exception_list: [
      {
        type: "Error",
        value: "long",
        stacktrace: {
          type: "raw",
          frames: ["x".repeat(27_000), `app-${String(hours)}.py`].map(
            (filename) => ({ platform: "python", in_app: true, filename }),
          ),
        },
      },
    ],
  }),
  timestamp: daysAgo(1 + hours / 24),
  receivedAt: daysAgo(1 + hours / 24),
});

const RESULT_BYTES = 1024 * 1024;

const withinResultLimit = <Value, Failure, Needs>(
  asking: Effect.Effect<Value, Failure, Needs>,
) => {
  const archive = archiveQuery(issueArchive(sentRows));
  return Effect.provideService(asking, EventQuery, {
    ...archive,
    run: (sql, maxBytes = RESULT_BYTES) =>
      Effect.gen(function* run() {
        const answer = yield* archive.run(sql, maxBytes);
        return JSON.stringify(answer.rows).length > maxBytes
          ? yield* new QueryResultTooLarge({ limit: maxBytes })
          : answer;
      }),
  });
};

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* resetPersons;
    yield* query("truncate error_issues").pipe(Effect.provide(adminLayer));
    resetSentRows();
  }),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "issues after a person's events are erased",
  (it) => {
    it.effect("ranks and titles issues by the events that are left", () =>
      Effect.gen(function* test() {
        yield* write([
          crash("user-2", "first", "2026-12-04T12:00:00Z"),
          crash("user-3", "second", "2026-12-05T12:00:00Z"),
          crash("user-1", "newest", "2026-12-07T12:00:00Z"),
          crash("user-2", "solo", "2026-12-06T12:00:00Z"),
        ]).pipe(Effect.provide(sinkLayer));
        yield* call(
          `/1/persons/${yield* personIdOf("user-1")}/?delete_events=true`,
          { method: "DELETE" },
        );
        const page = yield* call("/1/error_tracking/query/issues/", {
          method: "POST",
          body: {
            status: "all",
            orderBy: "last_seen",
            dateRange: { date_from: "2026-12-01" },
            limit: 1,
          },
        });
        expect(page.body).toMatchObject({
          results: [{ description: "solo", last_seen: "2026-12-06T12:00:00Z" }],
          hasMore: true,
        });
        const shared = (yield* visibleIssues).find(
          ({ occurrences }) => occurrences === 2,
        );
        const id = shared?.id ?? "";
        const detail = yield* call("/1/error_tracking/query/issue/", {
          method: "POST",
          body: { issueId: id, dateRange: { date_from: "2026-12-01" } },
        });
        expect(detail.body).toMatchObject({ description: "first" });
        expect(shared?.description).toBe("first");
        yield* call(`/1/error_tracking/issues/${id}/`, {
          method: "PATCH",
          body: { description: "first" },
        });
        expect(
          yield* count("error_issues where description_edited or name_edited"),
        ).toBe(0);
      }),
    );

    it.effect("reads counts, details and missing titles side by side", () =>
      Effect.gen(function* test() {
        yield* write([
          crash("user-2", "left", daysAgo(3)),
          crash("user-2", "solo", daysAgo(2)),
          crash("user-1", "gone", daysAgo(1)),
        ]).pipe(Effect.provide(sinkLayer));
        yield* call(
          `/1/persons/${yield* personIdOf("user-1")}/?delete_events=true`,
          { method: "DELETE" },
        );
        const archive = archiveQuery(issueArchive(sentRows));
        const allStarted = yield* Deferred.make<true>();
        let started = 0;
        const page = yield* request("/1/error_tracking/query/issues/", {
          method: "POST",
          body: { orderBy: "last_seen", limit: 1 },
        }).pipe(
          Effect.provideService(EventQuery, {
            ...archive,
            run: (...asked) =>
              Effect.gen(function* run() {
                started += 1;
                if (started === 3) {
                  yield* Deferred.succeed(allStarted, true);
                }
                yield* Deferred.await(allStarted);
                return yield* archive.run(...asked);
              }),
          }),
          Effect.timeout("5 seconds"),
        );
        expect(page.body).toMatchObject({
          results: [{ description: "solo", aggregations: { occurrences: 1 } }],
          hasMore: true,
        });
        expect(started).toBe(3);
      }),
    );

    it.effect("lists issues whose sources together pass the result limit", () =>
      Effect.gen(function* test() {
        yield* write(
          [...Array.from({ length: 40 }, (_unused, at) => at), 7].map((hours) =>
            longStack(hours),
          ),
        ).pipe(Effect.provide(sinkLayer));
        const page = yield* request("/1/error_tracking/query/issues/", {
          method: "POST",
          body: { orderBy: "occurrences", limit: 2 },
        }).pipe(withinResultLimit);
        expect(page.status).toBe(200);
        expect(page.body).toMatchObject({
          results: [
            { source: "app-7.py", aggregations: { occurrences: 2 } },
            { source: "app-0.py", aggregations: { occurrences: 1 } },
          ],
          hasMore: true,
        });
      }),
    );

    it.effect("lists a page that fits when the spare issues don't", () =>
      Effect.gen(function* test() {
        yield* write([
          crash("user-2", "gone", daysAgo(4)),
          ...Array.from({ length: 40 }, (_unused, at) => longStack(at)),
        ]).pipe(Effect.provide(sinkLayer));
        yield* call(
          `/1/persons/${yield* personIdOf("user-2")}/?delete_events=true`,
          { method: "DELETE" },
        );
        const page = yield* request("/1/error_tracking/query/issues/", {
          method: "POST",
          body: { orderBy: "last_seen", limit: 15 },
        }).pipe(withinResultLimit);
        expect(page.body).toMatchObject({
          results: Array.from({ length: 15 }, (_unused, at) => ({
            source: `app-${String(at)}.py`,
            aggregations: { occurrences: 1 },
          })),
          hasMore: true,
        });
      }),
    );

    it.effect("counts a person with two distinct IDs as one user", () =>
      Effect.gen(function* test() {
        yield* write([
          crash(ANON, "shared", daysAgo(3)),
          crash("user-1", "shared", daysAgo(2)),
          crash("user-2", "shared", daysAgo(1)),
        ]).pipe(Effect.provide(sinkLayer));
        const page = yield* call("/1/error_tracking/query/issues/", {
          method: "POST",
          body: { orderBy: "last_seen" },
        });
        expect(page.body).toMatchObject({
          results: [{ aggregations: { occurrences: 3, users: 2 } }],
        });
      }),
    );

    it.effect(
      "doesn't take any event's message sent back for a person's edit",
      () =>
        Effect.gen(function* test() {
          const long = `${"long message ".repeat(40)}end`;
          yield* write([
            crash("user-2", "first", daysAgo(20)),
            crash("user-3", `it's "quoted"`, daysAgo(12)),
            crash("user-3", long, daysAgo(11)),
          ]).pipe(Effect.provide(sinkLayer));
          yield* query(
            "update error_issues set name = null, description = null",
          );
          const [before] = yield* query<{ id: string }>(
            "select id::text as id from error_issues",
          );
          const path = `/1/error_tracking/issues/${before?.id ?? ""}/`;
          const send = (description: string) =>
            Effect.gen(function* update() {
              yield* query(
                "update error_issues set description = null, description_edited = false",
              );
              const { status } = yield* call(path, {
                method: "PATCH",
                body: { description },
              });
              expect(status).toBe(200);
              return yield* count("error_issues where description_edited");
            });
          yield* write([crash("user-2", "second", daysAgo(0))]).pipe(
            Effect.provide(sinkLayer),
          );
          const cut = `${long.slice(0, 272)}… [truncated from ${long.length} chars]`;
          for (const generated of ["first", `it's "quoted"`, "second", long]) {
            expect(yield* send(generated), generated).toBe(0);
          }
          expect(cut).toHaveLength(300);
          expect(yield* send(cut)).toBe(0);
          for (const typed of [
            "fir",
            "First",
            "Fix this one first",
            "first… [truncated from 5 chars]",
          ]) {
            expect(yield* send(typed), typed).toBe(1);
          }
        }),
    );

    it.effect(
      "forgets a stored description sent back in the list's shortened form",
      () =>
        Effect.gen(function* test() {
          const message = "private text ".repeat(40);
          yield* write([
            crash("user-1", message, daysAgo(2)),
            crash("user-2", "theirs", daysAgo(1)),
          ]).pipe(Effect.provide(sinkLayer));
          const [issue] = yield* query<{ id: string; description: string }>(
            "select id::text as id, description from error_issues",
          );
          expect(issue?.description).toBe(message);
          const { status } = yield* call(
            `/1/error_tracking/issues/${issue?.id ?? ""}/`,
            {
              method: "PATCH",
              body: { description: truncatedText(message, 300) },
            },
          );
          expect(status).toBe(200);
          yield* call(
            `/1/persons/${yield* personIdOf("user-1")}/?delete_events=true`,
            { method: "DELETE" },
          );
          expect(yield* visibleIssues).toMatchObject([
            { description: "theirs" },
          ]);
        }),
    );

    it.effect("keeps listing an old issue whose newest event was erased", () =>
      Effect.gen(function* test() {
        yield* write([
          crash("user-2", "older", daysAgo(12)),
          crash("user-1", "newer", daysAgo(10)),
        ]).pipe(Effect.provide(sinkLayer));
        yield* call(
          `/1/persons/${yield* personIdOf("user-1")}/?delete_events=true`,
          { method: "DELETE" },
        );
        const listed = yield* call("/1/error_tracking/issues/?limit=1");
        expect(listed.body).toMatchObject({
          results: [{ description: "older" }],
        });
      }),
    );

    it.effect(
      "keeps an issue's place in the list after its events are gone",
      () =>
        Effect.gen(function* test() {
          yield* write([crash("user-2", "left", daysAgo(2))]).pipe(
            Effect.provide(sinkLayer),
          );
          yield* write([crash("user-1", "solo", daysAgo(1))]).pipe(
            Effect.provide(sinkLayer),
          );
          yield* call(
            `/1/persons/${yield* personIdOf("user-1")}/?delete_events=true`,
            { method: "DELETE" },
          );
          const listed = yield* call("/1/error_tracking/issues/?limit=1");
          expect(listed.body).toMatchObject({
            count: 2,
            results: [{ name: null, description: null }],
          });
          const [erased] = yield* query<{ id: string }>(
            "select id::text as id from error_issues order by last_seen desc limit 1",
          );
          expect(listed.body).toHaveProperty("results.0.id", erased?.id);
        }),
    );
  },
);
