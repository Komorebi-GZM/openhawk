import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { AtomRegistry } from "effect/reactivity";

import type { IngestEvent } from "@/server/ingest/envelope";
import { EventSink } from "@/server/ingest/event-sink";
import { WebCryptoLayer } from "@/server/lib/crypto";
import { ReplayStore, bucketReplayStore } from "@/server/storage/replay-store";
import { adminLayer } from "@/server/testing/admin-database";
import { ORIGIN, serve, testApp } from "@/server/testing/app";
import { hashedKey } from "@/server/testing/keys";
import { memoryBucket } from "@/server/testing/memory-bucket";
import { ProjectedStream } from "@/server/testing/projected-stream";

import { snapshotsAtom } from "./recordings.ts";
import type { Respond } from "./request.ts";
import { fakeApi } from "./testing/fake-api.ts";

const KEY = "phx_player_key";
const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const run = <Success>(
  effect: Effect.Effect<Success, unknown, PgClient.PgClient | EventSink>,
) =>
  Effect.runPromise(Effect.provide(effect, Layer.merge(sinkLayer, adminLayer)));

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const snapshot = (time: number, type: number): IngestEvent => ({
  token: "phc_test",
  uuid: `0193f6d2-7c1e-7000-8000-${String(time).padStart(12, "0")}`,
  event: "$snapshot",
  distinctId: "user-1",
  properties: {
    $session_id: "s1",
    $window_id: "w1",
    $snapshot_data: [{ type, timestamp: time, data: {} }],
  },
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: "2026-12-07T12:00:01.000Z",
});

const ingest = (event: IngestEvent) =>
  run(
    Effect.flatMap(EventSink, (sink) => sink.write([event], { replay: true })),
  );

const STORED = [...Array.from({ length: 11 }).keys()].map(
  (index) => (index + 1) * 1000,
);
const LATE = 500;

let rangeReads = 0;

const fromServer: Respond = async (request) => {
  if (new URL(request.url).searchParams.has("start_blob_key")) {
    rangeReads += 1;
    if (rangeReads === 2) {
      await ingest(snapshot(LATE, 3));
    }
  }
  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${KEY}`);
  return Effect.runPromise(
    serve(new Request(request, { headers }), {
      database: adminLayer,
      replays,
    }).pipe(Effect.provide(testApp)),
  );
};

beforeEach(async () => {
  bucket.objects.clear();
  rangeReads = 0;
  await run(
    Effect.gen(function* seed() {
      yield* query(
        "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
      );
      yield* query(
        "insert into projects (token, name, replay_retention_days, settings) values ('phc_test', 'test', 36500, jsonb_build_object('session_recording_opt_in', true))",
      );
      yield* query(
        `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
      );
    }),
  );
  await Promise.all(
    STORED.map((time) => ingest(snapshot(time, time === STORED[0] ? 2 : 3))),
  );
});

it.live(
  "plays every block once when a late block arrives between range reads",
  () =>
    Effect.gen(function* test() {
      const registry = yield* AtomRegistry.AtomRegistry;
      const windows = yield* AtomRegistry.getResult(
        registry,
        snapshotsAtom({ projectId: 1, sessionId: "s1" }),
        { suspendOnWaiting: true },
      );
      expect(
        windows.map((window) => window.events.map((event) => event.timestamp)),
      ).toEqual([[LATE, ...STORED]]);
    }).pipe(Effect.provide(fakeApi(ORIGIN, fromServer))),
);
