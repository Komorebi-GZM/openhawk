import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";
import { snappyBlock } from "./snappy.ts";

const MAX_RANGE_BYTES = 16 * 1024 * 1024;
const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_blocks_key";
const SNAPSHOTS = "/api/projects/1/session_recordings/s1/snapshots";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const snapshot = (windowId: string, times: readonly number[]): IngestEvent => ({
  token: "phc_test",
  uuid: `0193f6d2-7c1e-7000-8000-${String(times[0]).padStart(12, "0")}`,
  event: "$snapshot",
  distinctId: "user-1",
  properties: {
    $session_id: "s1",
    $window_id: windowId,
    $snapshot_data: times.map((timestamp) => ({ type: 3, timestamp })),
  },
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: "2026-12-07T12:00:01.000Z",
});

const blocks = (params: string) =>
  app.call(
    `${SNAPSHOTS}?source=blob_v2&${params}`,
    { headers: { authorization: `Bearer ${KEY}` } },
    { database: adminLayer, replays },
  );

const sources = () =>
  Effect.map(
    app.call(
      `${SNAPSHOTS}/`,
      { headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer, replays },
    ),
    (response) =>
      Schema.decodeUnknownSync(
        Schema.Struct({ sources_version: Schema.String }),
      )(response.body),
  );

const ingest = (event: IngestEvent) =>
  Effect.provide(
    Effect.flatMap(EventSink, (sink) => sink.write([event], { replay: true })),
    sinkLayer,
  );

const line = (windowId: string, time: number): string =>
  `["${windowId}",{"type":3,"timestamp":${time}}]`;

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
    yield* Effect.flatMap(EventSink, (sink) =>
      Effect.andThen(
        sink.write([snapshot("w1", [1000, 1500])], { replay: true }),
        sink.write([snapshot("w1", [2500, 3000])], { replay: true }),
      ),
    );
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("snapshot blocks in R2", () => {
    it.effect("are stored gzipped", () =>
      Effect.sync(() => {
        const stored = [...bucket.objects.entries()].map(([key, value]) => [
          key.endsWith(".jsonl.gz"),
          typeof value === "string" ? [] : [value[0], value[1]],
        ]);
        expect(stored).toEqual([
          [true, [0x1f, 0x8b]],
          [true, [0x1f, 0x8b]],
        ]);
      }),
    );

    it.effect("are capped per range by their uncompressed size", () =>
      Effect.gen(function* test() {
        const first = [...bucket.objects.keys()].toSorted().at(0) ?? "";
        const stored = bucket.objects.get(first) ?? "";
        bucket.objects.delete(first);
        const oversized = first.replace(
          /\.\d+\.jsonl\.gz$/u,
          `.${MAX_RANGE_BYTES + 1}.jsonl.gz`,
        );
        bucket.objects.set(oversized, stored);
        const sql = yield* PgClient.PgClient;
        const changed =
          yield* sql`update session_recording_blocks set object_key=${oversized},size=${MAX_RANGE_BYTES + 1} where project_id=1 and session_id='s1' and object_key=${first} returning object_key`;
        expect(changed).toHaveLength(1);
        const response = yield* blocks("start_blob_key=0&end_blob_key=0");
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({
          detail: `Cannot request more than ${MAX_RANGE_BYTES} bytes of blocks at once`,
          attr: "end_blob_key",
        });
      }),
    );

    it.effect("are served as JSON lines", () =>
      Effect.gen(function* test() {
        const response = yield* blocks("start_blob_key=0&end_blob_key=1");
        expect(response.status).toBe(200);
        expect(response.text).toBe(
          [
            line("w1", 1000),
            line("w1", 1500),
            line("w1", 2500),
            line("w1", 3000),
          ].join("\n"),
        );
      }),
    );

    it.effect(
      "are refused for a listed version once a late block moves their positions",
      () =>
        Effect.gen(function* test() {
          const { sources_version: version } = yield* sources();
          expect(version).toMatch(/^2\.[\da-f]{64}$/u);
          yield* ingest(snapshot("w1", [500, 600]));
          const pinned = yield* blocks(
            `start_blob_key=1&end_blob_key=1&sources_version=${version}`,
          );
          expect(pinned.status).toBe(409);
          expect(pinned.body).toMatchObject({ code: "conflict" });
          const unpinned = yield* blocks("start_blob_key=1&end_blob_key=1");
          expect(unpinned.text).toBe(
            [line("w1", 1000), line("w1", 1500)].join("\n"),
          );
        }),
    );

    it.effect(
      "are served for a listed version while new blocks only follow them",
      () =>
        Effect.gen(function* test() {
          const { sources_version: version } = yield* sources();
          yield* ingest(snapshot("w1", [9000, 9500]));
          const response = yield* blocks(
            `start_blob_key=1&end_blob_key=1&sources_version=${version}`,
          );
          expect(response.status).toBe(200);
          expect(response.text).toBe(
            [line("w1", 2500), line("w1", 3000)].join("\n"),
          );
          const past = yield* blocks(
            `start_blob_key=2&end_blob_key=2&sources_version=${version}`,
          );
          expect(past.status).toBe(404);
        }),
    );

    it.effect("are served as Snappy blocks", () =>
      Effect.gen(function* test() {
        const response = yield* blocks(
          "start_blob_key=0&end_blob_key=1&decompress=false",
        );
        const encoder = new TextEncoder();
        const expected: number[] = [];
        for (const body of [
          `${line("w1", 1000)}\n${line("w1", 1500)}\n`,
          `${line("w1", 2500)}\n${line("w1", 3000)}\n`,
        ]) {
          const block = snappyBlock(encoder.encode(body));
          expected.push(0, 0, 0, block.byteLength, ...block);
        }
        expect([...response.bytes]).toEqual(expected);
      }),
    );
  });
});
