import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { postHogIsoAt } from "../lib/time.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);

const KEY = "phx_test_key";
const T0 = Date.now() - 60_000;
const DAY = 86_400_000;

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const capture = (path: string, items: readonly object[]) =>
  Effect.gen(function* post() {
    const answer = yield* app.call(
      path,
      { method: "POST", body: JSON.stringify(items) },
      { database: adminLayer, replays },
    );
    expect(answer.status).toBe(200);
  });

const recording = (session: string) =>
  Effect.gen(function* fetched() {
    const answer = yield* app.call(
      `/api/projects/1/session_recordings/${session}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer, replays },
    );
    return answer.body;
  });

const snapshotRequest = (
  uuid: string,
  session: string,
  events: readonly object[],
) => [
  {
    uuid,
    event: "$snapshot",
    offset: 10,
    properties: {
      token: "phc_test",
      distinct_id: "user-1",
      $session_id: session,
      $window_id: "w1",
      $snapshot_source: "web",
      $lib: "web",
      $snapshot_data: events,
    },
  },
];

const click = (at: number) => ({
  type: 3,
  timestamp: T0 + at,
  data: { source: 2, type: 2, id: 1 },
});
const move = (at: number) => ({
  type: 3,
  timestamp: T0 + at,
  data: { source: 1, positions: [] },
});
const input = (at: number) => ({
  type: 3,
  timestamp: T0 + at,
  data: { source: 5, text: "*" },
});
const log = (at: number, level: string) => ({
  type: 6,
  timestamp: T0 + at,
  data: { plugin: "rrweb/console@1", payload: { level, payload: ["x"] } },
});

const FIRST = snapshotRequest("0193f6d2-7c1e-7000-8000-0000000000a1", "rec", [
  { type: 4, timestamp: T0, data: { href: "https://app.test/signup?x=1" } },
  { type: 2, timestamp: T0 + 5, data: {} },
  move(1000),
  click(1500),
  input(2000),
  log(2100, "log"),
  log(2200, "error"),
]);
const SECOND = snapshotRequest("0193f6d2-7c1e-7000-8000-0000000000a2", "rec", [
  { type: 4, timestamp: T0 + 20_000, data: { href: "https://app.test/dash" } },
  click(21_000),
  click(21_500),
  log(22_000, "warn"),
]);

const THIRD = snapshotRequest("0193f6d2-7c1e-7000-8000-0000000000a3", "rec", [
  click(30_000),
]);

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days, settings) values ('phc_test', 'test', 36500, jsonb_build_object('session_recording_opt_in', true))",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "recording metadata",
  (it) => {
    it.effect(
      "sums the session's blocks, once however often a request is retried",
      () =>
        Effect.gen(function* test() {
          yield* capture("/e/", [
            {
              event: "$pageview",
              properties: {
                token: "phc_test",
                distinct_id: "user-1",
                $current_url: "https://app.test/signup",
              },
            },
          ]);
          yield* capture("/s/", SECOND);
          yield* capture("/s/", FIRST);
          yield* capture("/s/", FIRST);
          const body = yield* recording("rec");
          expect(body).toMatchObject({
            id: "rec",
            distinct_id: "user-1",
            start_time: postHogIsoAt(T0),
            end_time: postHogIsoAt(T0 + 22_000),
            recording_duration: 22,
            click_count: 3,
            keypress_count: 1,
            mouse_activity_count: 4,
            console_log_count: 1,
            console_warn_count: 1,
            console_error_count: 1,
            active_seconds: 2,
            inactive_seconds: 19,
            start_url: "https://app.test/signup?x=1",
            snapshot_source: "web",
            snapshot_library: "web",
            event_count: 11,
            person: {
              distinct_ids: ["user-1"],
              properties: {
                $current_url: "https://app.test/signup",
                $initial_current_url: "https://app.test/signup",
              },
            },
          });
          expect(body).not.toHaveProperty("person.is_identified");
          expect(body).not.toHaveProperty("person.type");
          const counts = yield* query(
            "select count(*)::int as blocks from session_recording_blocks",
          );
          expect(counts).toEqual([{ blocks: 2 }]);
        }),
    );

    it.effect("sends a placeholder person for a distinct id without one", () =>
      Effect.gen(function* test() {
        yield* capture("/s/", FIRST);
        expect(yield* recording("rec")).toMatchObject({
          person: {
            id: null,
            name: null,
            distinct_ids: ["user-1"],
            properties: {},
            created_at: null,
            last_seen_at: null,
          },
        });
      }),
    );

    it.effect("leaves the counts null for a recording without blocks", () =>
      Effect.gen(function* test() {
        yield* query(
          "insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at) values (1, 'old', 'user-1', now(), now(), now())",
        );
        expect(yield* recording("old")).toMatchObject({
          click_count: null,
          active_seconds: null,
          start_url: null,
          snapshot_source: null,
          ongoing: true,
        });
      }),
    );

    it.effect(
      "counts retention from midnight UTC of the day a recording started, as PostHog does",
      () =>
        Effect.gen(function* test() {
          yield* query(
            "insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, retention_period_days, first_received_at) values (1, 'rec', 'user-1', now() - interval '2 days', now() - interval '2 days', 7, now())",
          );
          const sql = yield* PgClient.PgClient;
          const [stored] = yield* sql<{ readonly started: number }>`
          select (extract(epoch from first_timestamp) * 1000)::float8 as started
          from session_recordings
        `;
          const now = Date.now();
          const expiry =
            Math.floor((stored?.started ?? 0) / DAY) * DAY + 7 * DAY;
          expect(yield* recording("rec")).toMatchObject({
            retention_period_days: 7,
            expiry_time: postHogIsoAt(expiry),
            recording_ttl: Math.floor(expiry / DAY) - Math.floor(now / DAY),
          });
          expect(yield* recording("?date_from=-30d")).toMatchObject({
            results: [{ id: "rec", expiry_time: postHogIsoAt(expiry) }],
          });
          yield* query(
            "update session_recordings set first_timestamp = date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' - interval '7 days 1 second'",
          );
          expect(yield* recording("rec")).toMatchObject({
            type: "invalid_request",
            code: "not_found",
          });
          expect(yield* recording("?date_from=-30d")).toMatchObject({
            results: [],
          });
        }),
    );

    it.effect(
      "keeps the retention a recording was stored with when its project's changes",
      () =>
        Effect.gen(function* test() {
          yield* capture("/s/", FIRST);
          yield* query("update projects set replay_retention_days = 1");
          expect(yield* recording("rec")).toMatchObject({
            id: "rec",
            retention_period_days: 36_500,
          });
          expect(yield* recording("?date_from=-36500d")).toMatchObject({
            results: [{ id: "rec", retention_period_days: 36_500 }],
          });
        }),
    );

    it.effect(
      "keeps a recording's first retention for its new blocks, as PostHog does",
      () =>
        Effect.gen(function* test() {
          yield* capture("/s/", FIRST);
          yield* query("update projects set replay_retention_days = 40000");
          yield* capture("/s/", FIRST);
          expect(yield* recording("rec")).toMatchObject({
            retention_period_days: 36_500,
          });
          yield* capture("/s/", SECOND);
          expect(yield* recording("rec")).toMatchObject({
            retention_period_days: 36_500,
          });
          yield* query("update projects set replay_retention_days = 7");
          yield* capture("/s/", THIRD);
          expect(yield* recording("rec")).toMatchObject({
            retention_period_days: 36_500,
          });
        }),
    );
  },
);
