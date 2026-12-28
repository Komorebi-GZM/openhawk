import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);

const KEY = "phx_test_key";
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

const slowClock = () => `/s/?_=${Date.now() - 40 * DAY}`;

const freshAndSlowBlocks = (session: string) => {
  const now = Date.now();
  const fresh = snapshotRequest(crypto.randomUUID(), session, [
    { type: 4, timestamp: now, data: { href: "https://app.test/" } },
    { type: 2, timestamp: now + 5, data: {} },
  ]);
  const slow = snapshotRequest(crypto.randomUUID(), session, [
    { type: 3, timestamp: now - 40 * DAY, data: { source: 5 } },
  ]);
  return { fresh, slow };
};

const fortyDaysOld = (session: string) =>
  snapshotRequest(crypto.randomUUID(), session, [
    {
      type: 4,
      timestamp: Date.now() - 40 * DAY,
      data: { href: "https://app.test/" },
    },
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
  "a recording's clock",
  (it) => {
    it.effect(
      "keeps a fresh recording when a block from a clock 40 days slow arrives before or after it",
      () =>
        Effect.gen(function* test() {
          yield* query("update projects set replay_retention_days = 30");
          const before = freshAndSlowBlocks("before");
          yield* capture(slowClock(), before.slow);
          yield* capture(`/s/?_=${Date.now()}`, before.fresh);
          const after = freshAndSlowBlocks("after");
          yield* capture(`/s/?_=${Date.now()}`, after.fresh);
          yield* capture(slowClock(), after.slow);
          expect(
            yield* query(
              "select session_id, expires_at > now() + interval '29 days' as kept from session_recordings order by session_id",
            ),
          ).toEqual([
            { session_id: "after", kept: true },
            { session_id: "before", kept: true },
          ]);
        }),
    );

    it.effect(
      "stores a recording whose _ clock is far in the future at the browser's times",
      () =>
        Effect.gen(function* test() {
          const start = Date.now() - 60_000;
          yield* capture(
            `/s/?_=${Date.UTC(9000, 0, 1)}`,
            snapshotRequest(crypto.randomUUID(), "far", [
              {
                type: 4,
                timestamp: start,
                data: { href: "https://app.test/" },
              },
            ]),
          );
          expect(
            yield* query(
              "select (extract(epoch from first_timestamp) * 1000)::bigint::text as first from session_recordings",
            ),
          ).toEqual([{ first: String(start) }]);
        }),
    );

    it.effect(
      "keeps a fresh recording when a 40-day-old block sent without a clock arrives before, after or with it",
      () =>
        Effect.gen(function* test() {
          yield* query("update projects set replay_retention_days = 30");
          const before = freshAndSlowBlocks("before");
          yield* capture("/s/", before.slow);
          yield* capture(`/s/?_=${Date.now()}`, before.fresh);
          const after = freshAndSlowBlocks("after");
          yield* capture(`/s/?_=${Date.now()}`, after.fresh);
          yield* capture("/s/", after.slow);
          const together = freshAndSlowBlocks("together");
          yield* capture("/s/", [...together.slow, ...together.fresh]);
          for (const session of ["before", "after", "together"]) {
            expect(yield* recording(session)).toMatchObject({ id: session });
          }
          expect(
            yield* query(
              "select session_id, expires_at > now() + interval '29 days' as kept from session_recordings order by session_id",
            ),
          ).toEqual([
            { session_id: "after", kept: true },
            { session_id: "before", kept: true },
            { session_id: "together", kept: true },
          ]);
        }),
    );

    it.effect(
      "keeps a 40-day-old recording for its full period from arrival, whether the sending clock is accurate or 40 days slow",
      () =>
        Effect.gen(function* test() {
          yield* query("update projects set replay_retention_days = 30");
          yield* capture(`/s/?_=${Date.now()}`, fortyDaysOld("backfill"));
          yield* capture(
            `/s/?_=${Date.now() - 40 * DAY}`,
            fortyDaysOld("slow"),
          );
          expect(
            yield* query(
              "select session_id, expires_at > now() + interval '29 days' as kept from session_recordings order by session_id",
            ),
          ).toEqual([
            { session_id: "backfill", kept: true },
            { session_id: "slow", kept: true },
          ]);
        }),
    );

    it.effect(
      "keeps a recording's range when a retry's clock skew rounds differently",
      () =>
        Effect.gen(function* test() {
          const start = Date.now();
          const request = snapshotRequest(
            "0193f6d2-7c1e-7000-8000-0000000000a4",
            "retry",
            [
              {
                type: 4,
                timestamp: start,
                data: { href: "https://app.test/" },
              },
              { type: 2, timestamp: start + 5, data: {} },
            ],
          );
          yield* capture(`/s/?_=${Date.now() + 300_000}`, request);
          yield* capture(`/s/?_=${Date.now()}`, request);
          expect(
            yield* query(
              "select (extract(epoch from first_timestamp) * 1000)::bigint::text as first, (extract(epoch from last_timestamp) * 1000)::bigint::text as last from session_recordings where session_id = 'retry'",
            ),
          ).toEqual([
            {
              first: String(start - 300_000),
              last: String(start + 5 - 300_000),
            },
          ]);
        }),
    );

    it.effect(
      "keeps a recording's range when copies with different clock skews race",
      () =>
        Effect.gen(function* test() {
          const start = Date.now();
          const request = snapshotRequest(
            "0193f6d2-7c1e-7000-8000-0000000000a5",
            "race",
            [
              {
                type: 4,
                timestamp: start,
                data: { href: "https://app.test/" },
              },
              { type: 2, timestamp: start + 5, data: {} },
            ],
          );
          yield* Effect.all(
            [
              capture(`/s/?_=${Date.now() + 300_000}`, request),
              capture(`/s/?_=${Date.now()}`, request),
            ],
            { concurrency: "unbounded" },
          );
          expect(
            yield* query(
              "select ((extract(epoch from last_timestamp) - extract(epoch from first_timestamp)) * 1000)::int as span from session_recordings where session_id = 'race'",
            ),
          ).toEqual([{ span: 5 }]);
        }),
    );

    it.effect(
      "keeps a fresh recording flushed after its browser's clock jumped 40 days ahead",
      () =>
        Effect.gen(function* test() {
          yield* query("update projects set replay_retention_days = 30");
          const start = Date.now();
          yield* capture(
            `/s/?_=${Date.now() + 40 * DAY}`,
            snapshotRequest(crypto.randomUUID(), "jumped", [
              {
                type: 4,
                timestamp: start,
                data: { href: "https://app.test/" },
              },
              { type: 2, timestamp: start + 5, data: {} },
            ]),
          );
          expect(
            yield* query(
              "select (extract(epoch from first_timestamp) * 1000)::bigint::text as first, expires_at > now() + interval '29 days' as kept from session_recordings",
            ),
          ).toEqual([{ first: String(start), kept: true }]);
        }),
    );

    it.effect(
      "lists a recording when a block's send clock is far behind, without moving its end ahead",
      () =>
        Effect.gen(function* test() {
          const start = Date.now();
          yield* capture(
            `/s/?_=${Date.now()}`,
            snapshotRequest(crypto.randomUUID(), "behind", [
              {
                type: 4,
                timestamp: start,
                data: { href: "https://app.test/" },
              },
            ]),
          );
          for (const sentAt of [
            "1900-01-01T00:00:00Z",
            "1996-01-01T00:00:00Z",
          ]) {
            const [block] = snapshotRequest(crypto.randomUUID(), "behind", [
              { type: 3, timestamp: start + 5, data: { source: 5 } },
            ]);
            yield* capture(`/s/?_=${Date.now()}`, [
              { ...block, sent_at: sentAt },
            ]);
          }
          expect(
            yield* query(
              "select (extract(epoch from last_timestamp) * 1000)::bigint::text as last from session_recordings",
            ),
          ).toEqual([{ last: String(start + 5) }]);
          const answer = yield* app.call(
            "/api/projects/1/session_recordings?order=duration",
            { headers: { authorization: `Bearer ${KEY}` } },
            { database: adminLayer, replays },
          );
          expect(answer.status).toBe(200);
        }),
    );
  },
);
