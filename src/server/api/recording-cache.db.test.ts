import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_test_key";
const SESSION = "0193f6d2-7c1e-7000-8000-000000000abc";
const RECORDING = `/api/projects/1/session_recordings/${SESSION}`;

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const cacheControl = (path: string, sent: Sent = {}) =>
  Effect.map(
    app.call(
      path,
      { ...sent, headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer, replays },
    ),
    (answer) => ({
      status: answer.status,
      cacheControl: answer.headers["cache-control"],
    }),
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days, settings) values ('phc_test', 'test', 36500, jsonb_build_object('session_recording_opt_in', true))",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
    yield* Effect.flatMap(EventSink, (sink) =>
      sink.write(
        [
          {
            token: "phc_test",
            uuid: "0193f6d2-7c1e-7000-8000-000000000001",
            event: "$snapshot",
            distinctId: "user-1",
            properties: {
              $session_id: SESSION,
              $window_id: "w1",
              $snapshot_data: [{ type: 3, timestamp: 1000 }],
            },
            timestamp: "2026-12-07T12:00:00Z",
            receivedAt: "2026-12-07T12:00:01Z",
          },
        ],
        { replay: true },
      ),
    );
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "API answers and caches",
  (it) => {
    it.effect.each([
      ["the recording list", "/api/projects/1/session_recordings/", 200],
      ["a recording", `${RECORDING}/`, 200],
      ["a recording's sources", `${RECORDING}/snapshots`, 200],
      [
        "blocks as JSON lines",
        `${RECORDING}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=0`,
        200,
      ],
      [
        "blocks as snappy",
        `${RECORDING}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=0&decompress=false`,
        200,
      ],
      [
        "a block out of range",
        `${RECORDING}/snapshots?source=blob_v2&start_blob_key=5&end_blob_key=5`,
        404,
      ],
      ["the caller's own account", "/api/users/@me/", 200],
      ["the people of a project", "/api/projects/1/persons/", 200],
      ["the keys of an account", "/api/personal_api_keys/", 403],
    ] as const)("lets no cache keep %s", ([, path, status]) =>
      Effect.gen(function* test() {
        expect(yield* cacheControl(path)).toEqual({
          status,
          cacheControl: "private, no-store",
        });
      }),
    );

    it.effect("lets no cache keep an error about a recording", () =>
      Effect.gen(function* test() {
        const unauthenticated = yield* app.call(
          `${RECORDING}/snapshots`,
          {},
          { database: adminLayer, replays },
        );
        expect({
          status: unauthenticated.status,
          cacheControl: unauthenticated.headers["cache-control"],
        }).toEqual({ status: 401, cacheControl: "private, no-store" });
        expect(
          yield* cacheControl(`${RECORDING}/snapshots`, { method: "PUT" }),
        ).toEqual({ status: 405, cacheControl: "private, no-store" });
      }),
    );

    it.effect("lets no cache keep the answer to a recording's deletion", () =>
      Effect.gen(function* test() {
        expect(
          yield* cacheControl(`${RECORDING}/`, { method: "DELETE" }),
        ).toEqual({ status: 204, cacheControl: "private, no-store" });
      }),
    );
  },
);
