import { beforeAll, expect, layer } from "@effect/vitest";
import { Clock, Effect, Layer } from "effect";

import { recordingsByDay } from "../../shared/recordings-by-day.ts";
import { freshQueryCache } from "../hawkql/execute.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import {
  adminLayer,
  adminQuery,
  KEYS,
  SEED_TIMEOUT_MS,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { capturedLogs } from "../testing/logs.ts";
import { sentRows, resetSentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax, sample } from "../testing/sql-archive.ts";
import {
  call,
  otherProject,
  refused,
  select,
  sinkLayer,
  THREE_KEY,
  UNSEEDED_PROJECT,
} from "./sql-db-fixtures.ts";

const otherProjectElement = (sql: string) =>
  hawkqlSyntax(sql).replaceAll(/CAST\("\w+"\."_p0" AS \w+\)/gu, "'2'");

beforeAll(
  () =>
    Effect.gen(function* seed() {
      yield* seedTwoProjects;
      yield* adminQuery(
        `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[${UNSEEDED_PROJECT}], 'key', '${yield* hashedKey(THREE_KEY)}')`,
      );
    }).pipe(Effect.provide(adminLayer)),
  SEED_TIMEOUT_MS,
);

layer(Layer.mergeAll(adminLayer, sinkLayer, testApp), {
  excludeTestServices: true,
})("POST /api/projects/{id}/query", (it) => {
  it.effect.each([{ kind: "HogQLQuery" }, { kind: "HawkQLQuery" }])(
    "answers a $kind with PostHog's response fields",
    ({ kind }) =>
      Effect.gen(function* test() {
        const query =
          "select event, properties.secret, 1 as num, null as missing_value from events";
        expect((yield* call({ kind, query })).body).toEqual({
          columns: ["event", "secret", "num", "missing_value"],
          types: [
            ["event", "String"],
            ["secret", "Nullable(String)"],
            ["num", "Int64"],
            ["missing_value", "Nullable(Nothing)"],
          ],
          results: [["event-p1", "p1", 1, null]],
          hasMore: false,
          limit: 100,
          offset: 0,
          query,
        });
      }),
  );

  it.effect("refuses a query with PostHog's code and its position", () =>
    Effect.gen(function* () {
      expect(yield* refused({ query: "select\n  nope from events" })).toEqual({
        type: "validation_error",
        code: "hogql_query_error",
        detail: "Unknown field nope. (line 2, column 3)",
        attr: null,
        status: 400,
      });
    }),
  );

  it.effect.each([
    [
      "a row",
      "select event from events",
      otherProject,
      "clickhouse_at_capacity",
      "foreign",
    ],
    [
      "a packed bucket",
      "select event from events limit 20000",
      otherProject,
      "clickhouse_at_capacity",
      "foreign",
    ],
    [
      "a packed element",
      "select event from events limit 20000",
      otherProjectElement,
      "project_check_failed",
      "project_check_failed",
    ],
  ] as const)(
    "answers 503 instead of rows when %s names another project, and logs it once with the project",
    ([, query, transform, code, problem]) =>
      Effect.gen(function* () {
        const logs = capturedLogs();
        const answer = yield* logs.capture(refused({ query }, { transform }));
        expect(answer).toMatchObject({ status: 503, code });
        expect(answer.detail).toContain(
          "The query result failed the project check",
        );
        const errors = logs.lines.filter((line) => line.includes("ERROR"));
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('"message":"server_error"');
        expect(errors[0]).toContain(`"error":"project 1: ${problem}"`);
      }),
  );

  it.effect("shows each project only its own rows", () =>
    Effect.gen(function* test() {
      const query = "select event, distinct_id from events";
      expect((yield* select(query)).results).toEqual([["event-p1", "user-1"]]);
      expect(
        (yield* select(query, { key: KEYS[2], project: 2 })).results,
      ).toEqual([["event-p2", "user-2"]]);
      expect(
        yield* refused({ query: "select project_id from events" }),
      ).toMatchObject({ status: 400, code: "reserved_field" });
    }),
  );

  it.effect(
    "reads the exact rows sent by ingest through the scoped archive",
    () =>
      Effect.gen(function* test() {
        const event: IngestEvent = {
          token: "phc_one",
          uuid: "0193f6d2-7c1e-7000-8000-000000000999",
          event: "ingested",
          distinctId: "user-1",
          properties: {},
          timestamp: "2026-12-07T13:00:00.000Z",
          receivedAt: "2026-12-07T13:00:00.000Z",
        };
        resetSentRows();
        const sink = yield* EventSink;
        yield* sink.write([event]);
        expect(
          (yield* select("select event from events where event = 'ingested'", {
            records: sentRows,
          })).results,
        ).toEqual([["ingested"]]);
      }),
  );

  it.effect(
    "refuses a result that passes 16 MiB once its people have their IDs",
    () =>
      Effect.gen(function* test() {
        const people = Array.from(
          { length: 250 },
          (_unused, index) => `person_id as p${index}`,
        );
        expect(
          yield* refused(
            { query: `select ${people.join(", ")} from events limit 2000` },
            {
              records: Array.from({ length: 2000 }, (_unused, index) => ({
                ...sample(1, index),
                process_person: false,
              })),
            },
          ),
        ).toMatchObject({
          status: 422,
          code: "result_too_large",
          detail:
            "The query result is larger than 16777216 bytes. Aggregate, select fewer columns, or add a LIMIT.",
        });
      }),
  );

  it.effect("refuses a result just over 16 MiB with 422", () =>
    Effect.gen(function* test() {
      expect(
        yield* refused(
          { query: "select properties from events" },
          {
            records: Array.from({ length: 17 }, (_unused, index) =>
              sample(1, index, 1_000_000),
            ),
          },
        ),
      ).toMatchObject({ status: 422, code: "result_too_large" });
    }),
  );

  it.effect("refuses a row larger than the row cap", () =>
    Effect.gen(function* test() {
      expect(
        yield* refused(
          {
            query:
              "select concat(toString(properties), toString(properties)) as doubled from events",
          },
          { records: [sample(1, 1, 600_000)] },
        ),
      ).toMatchObject({
        status: 400,
        code: "query_error",
        detail: "A row is larger than 1048576 bytes.",
      });
    }),
  );

  it.effect.each([
    ["select * from persons", "unsupported_table", "query"],
    ["select * from api_keys", "hogql_query_error", null],
    ["select * from pg_class", "hogql_query_error", null],
    ["select pg_sleep(5)", "hogql_query_error", null],
    ["select 1; select 2", "hogql_syntax_error", null],
    ["delete from events", "hogql_syntax_error", null],
    ["set role openhawk", "hogql_syntax_error", null],
    ["select 1 as a, 2 as a from events", "hogql_query_error", null],
  ] as const)("refuses %s", ([query, code, attr]) =>
    Effect.gen(function* test() {
      expect(yield* refused({ query })).toMatchObject({
        status: 400,
        type: "validation_error",
        code,
        attr,
      });
    }),
  );

  it.effect.each([
    ["select count() from persons", "The persons table"],
    ["select 1 from person_distinct_ids", "The person_distinct_ids table"],
    ["select 1 from groups", "The groups table"],
    ["select person.properties.a from events", "person.properties"],
  ] as const)("says %s isn't available yet", ([query, subject]) =>
    Effect.gen(function* test() {
      const answer = yield* refused({ query });
      expect(answer.status).toBe(400);
      expect(answer.detail).toContain(
        `${subject} isn't available in HawkQL yet`,
      );
    }),
  );

  it.effect("does not expose upstream query errors", () =>
    Effect.gen(function* () {
      expect(
        yield* refused(
          { query: "select event from events" },
          { control: "error" },
        ),
      ).toMatchObject({
        status: 503,
        code: "clickhouse_at_capacity",
        detail: "Basin query failed",
      });
    }),
  );

  it.effect("interrupts a slow archive request at the deadline", () =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const control = { started: false, interrupted: false };
      const response = yield* call(
        { query: "select event from events" },
        { control, deadlineMs: 300 },
      );
      expect(response).toMatchObject({
        status: 504,
        body: { code: "query_timeout" },
      });
      expect(control).toEqual({ started: true, interrupted: true });
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(1500);
    }),
  );

  it.effect("needs the project's key", () =>
    Effect.gen(function* test() {
      expect(
        yield* refused({ query: "select 1" }, { key: KEYS[1], project: 2 }),
      ).toMatchObject({ status: 403, code: "permission_denied" });
      expect(
        yield* refused({ query: "select 1" }, { key: "phx_wrong" }),
      ).toMatchObject({ status: 401 });
    }),
  );

  it.effect("only takes POST", () =>
    Effect.gen(function* test() {
      expect(yield* refused(undefined, { method: "GET" })).toMatchObject({
        status: 405,
      });
    }),
  );

  it.effect("answers 503 when SQL isn't configured", () =>
    Effect.gen(function* test() {
      expect(
        yield* refused(
          { query: "select event from events" },
          { configured: false },
        ),
      ).toMatchObject({ status: 503, code: "clickhouse_at_capacity" });
    }),
  );

  it.effect("caches today's date and the text {today} apart", () =>
    Effect.gen(function* test() {
      const queryCache = freshQueryCache();
      const today = new Date(yield* Clock.currentTimeMillis)
        .toISOString()
        .slice(0, 10);
      for (const text of [today, "{today}"]) {
        const result = yield* select(`select '${text}' as text`, {
          queryCache,
        });
        expect(result.results).toEqual([[text]]);
      }
    }),
  );

  it.effect("answers a comparison with a rate of 0 out of 0", () =>
    Effect.gen(function* test() {
      const rate = "countIf(event = 'none') / countIf(event = 'none')";
      const { results } = yield* select(
        `select if(${rate} < 0.5, 'low', 'not low') from events`,
      );
      expect(results).toEqual([["not low"]]);
    }),
  );

  it.effect("answers a project with no rows", () =>
    Effect.gen(function* test() {
      const result = yield* select("select count() from events", {
        key: THREE_KEY,
        project: UNSEEDED_PROJECT,
      });
      expect(result.results).toEqual([[0]]);
    }),
  );

  it.effect(
    "counts recordings per day without expired or deleted recordings",
    () =>
      Effect.gen(function* test() {
        yield* adminQuery(
          `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, retention_period_days, first_received_at) values
              (${UNSEEDED_PROJECT}, 'kept', 'u', now() - interval '1 minute', now(), 30, now()),
              (${UNSEEDED_PROJECT}, 'expired', 'u', now() - interval '3 days', now() - interval '3 days', 1, now()),
              (${UNSEEDED_PROJECT}, 'erased', 'u', now() - interval '1 minute', now(), 30, now())`,
        );
        yield* adminQuery(
          `insert into replay_erasures (project_id, session_id) values (${UNSEEDED_PROJECT}, 'erased')`,
        );
        const result = yield* select(recordingsByDay(7), {
          key: THREE_KEY,
          project: UNSEEDED_PROJECT,
        });
        expect(result.results).toEqual([[expect.any(String), 1]]);
      }),
  );

  it.effect("refuses a body without a query string", () =>
    Effect.gen(function* test() {
      expect(yield* refused({ query: 1 })).toMatchObject({
        status: 400,
        code: "invalid_input",
      });
    }),
  );
});
