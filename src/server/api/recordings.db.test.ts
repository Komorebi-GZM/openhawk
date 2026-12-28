import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { postHogIsoAt } from "../lib/time.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  ProjectedStream,
  recordingSnapshot as snapshot,
} from "../testing/projected-stream.ts";
import { snappyBlock } from "./snappy.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_test_key";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, { replay: true }));

const request = (path: string, key: string | null = KEY) =>
  app.call(
    `/api/projects${path}`,
    key === null ? {} : { headers: { authorization: `Bearer ${key}` } },
    { database: adminLayer, replays },
  );

const deleteAgain = app
  .call(
    "/api/projects/1/session_recordings/again/",
    {
      method: "DELETE",
      headers: { authorization: `Bearer ${KEY}` },
    },
    { database: adminLayer, replays },
  )
  .pipe(Effect.asVoid);

const call = (path: string, key: string | null = KEY) =>
  Effect.map(request(path, key), ({ status, body }) => ({ status, body }));

const SNAPSHOTS = "/1/session_recordings/s1/snapshots";
const at = (ms: number): string => postHogIsoAt(ms);
const source = (index: number, start: number, end: number) => ({
  source: "blob_v2",
  start_timestamp: at(start),
  end_timestamp: at(end),
  blob_key: String(index),
});
const listing = (sources: readonly object[]) => ({
  sources,
  replay_proxy_token: null,
  block_token: null,
  block_token_expires_at: null,
});
const versionOf = (body: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ sources_version: Schema.String }))(
    body,
  ).sources_version;

const invalid = (detail: string, attr: string | null = null) => ({
  type: "validation_error",
  code: "invalid_input",
  detail,
  attr,
});

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days, settings) values ('phc_test', 'test', 36500, jsonb_build_object('session_recording_opt_in', true)), ('phc_other', 'other', 36500, jsonb_build_object('session_recording_opt_in', true))",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
    yield* write([snapshot("s1", "w1", [3000, 2500])]);
    yield* write([snapshot("s1", "w1", [1000]), snapshot("s1", "w2", [1500])]);
    yield* write([snapshot("s10", "w1", [9000])]);
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("session recording snapshots API: sources", () => {
    it.effect(
      "ignores a completed object upload whose transaction did not commit",
      () =>
        Effect.gen(function* test() {
          const url = `${
            SNAPSHOTS
          }?source=blob_v2&start_blob_key=0&end_blob_key=0&decompress=true`;
          const before = yield* call(url);
          expect(before.status).toBe(200);
          yield* replays.put({
            projectId: 1,
            sessionId: "s1",
            uuid: "0193f6d2-7c1e-7000-8000-000000000099",
            startMs: 1,
            endMs: 2,
            body: '["orphan",{"timestamp":1}]\n',
          });
          expect((yield* call(SNAPSHOTS)).body).toMatchObject(
            listing([source(0, 1000, 1500), source(1, 2500, 3000)]),
          );
          expect(yield* call(url)).toEqual(before);
        }),
    );

    it.effect("lists a block per stored request, in start order", () =>
      Effect.gen(function* test() {
        const { status, body } = yield* call(`${SNAPSHOTS}/`);
        expect(status).toBe(200);
        expect(body).toMatchObject(
          listing([source(0, 1000, 1500), source(1, 2500, 3000)]),
        );
        expect(versionOf(body)).toMatch(/^2\.[\da-f]{64}$/u);
      }),
    );

    it.effect("lists a recording with no stored blocks as none", () =>
      Effect.gen(function* test() {
        yield* query(
          "insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at) values (1, 'empty', 'u', now(), now(), now())",
        );
        const { status, body } = yield* call(
          "/1/session_recordings/empty/snapshots",
        );
        expect(status).toBe(200);
        expect(body).toMatchObject(listing([]));
        const blocks = yield* call(
          "/1/session_recordings/empty/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=0",
        );
        expect(blocks.status).toBe(404);
        expect(blocks.body).toMatchObject({
          detail: "Session recording not found",
        });
      }),
    );
  });

  describe("session recording snapshots API: blocks", () => {
    it.effect("sends a range of blocks as JSON lines", () =>
      Effect.gen(function* test() {
        const response = yield* request(
          `${SNAPSHOTS}?source=blob_v2&start_blob_key=0&end_blob_key=1`,
        );
        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toBe("application/jsonl");
        expect(response.headers["cache-control"]).toBe("private, no-store");
        expect(response.headers["content-disposition"]).toBe("inline");
        expect(response.text).toBe(
          [
            '["w1",{"type":3,"timestamp":1000}]',
            '["w2",{"type":3,"timestamp":1500}]',
            '["w1",{"type":3,"timestamp":2500}]',
            '["w1",{"type":3,"timestamp":3000}]',
          ].join("\n"),
        );
      }),
    );

    it.effect("sends one block, and none for an empty range", () =>
      Effect.gen(function* test() {
        const one = yield* request(
          `${SNAPSHOTS}?source=blob_v2&start_blob_key=1&end_blob_key=1`,
        );
        expect(one.text).toBe(
          '["w1",{"type":3,"timestamp":2500}]\n["w1",{"type":3,"timestamp":3000}]',
        );
        const none = yield* request(
          `${SNAPSHOTS}?source=blob_v2&start_blob_key=1&end_blob_key=0`,
        );
        expect(none.status).toBe(200);
        expect(none.text).toBe("");
        const backwards = yield* request(
          `${SNAPSHOTS}?source=blob_v2&start_blob_key=0&end_blob_key=-2`,
        );
        expect(backwards.status).toBe(200);
        expect(backwards.text).toBe("");
      }),
    );

    it.effect(
      "sends Snappy blocks behind their lengths with decompress=false",
      () =>
        Effect.gen(function* test() {
          const response = yield* request(
            `${SNAPSHOTS}?source=blob_v2&start_blob_key=0&end_blob_key=1&decompress=false`,
          );
          expect(response.status).toBe(200);
          expect(response.headers["content-type"]).toBe(
            "application/octet-stream",
          );
          const encoder = new TextEncoder();
          const blocks = [
            '["w1",{"type":3,"timestamp":1000}]\n["w2",{"type":3,"timestamp":1500}]\n',
            '["w1",{"type":3,"timestamp":2500}]\n["w1",{"type":3,"timestamp":3000}]\n',
          ].map((body) => snappyBlock(encoder.encode(body)));
          const expected: number[] = [];
          for (const block of blocks) {
            expected.push(0, 0, 0, block.byteLength, ...block);
          }
          expect([...response.bytes]).toEqual(expected);
        }),
    );

    it.effect("refuses bad parameters, including a range over 100 blocks", () =>
      Effect.gen(function* test() {
        const cases: [string, object][] = [
          [
            "?source=blob_v1",
            invalid("Invalid source must be one of [blob_v2, None]"),
          ],
          ["?source=", invalid("This field may not be blank.", "source")],
          [
            "?source=blob_v2&start_blob_key=0",
            invalid("Must provide both start blob key and end blob key"),
          ],
          [
            "?source=blob_v2&start_blob_key=a&end_blob_key=1",
            invalid("Blob keys must be integers"),
          ],
          [
            "?source=blob_v2&start_blob_key=0&end_blob_key=101",
            invalid("Cannot request more than 100 blob keys at once"),
          ],
          [
            "?decompress=maybe",
            invalid("Must be a valid boolean.", "decompress"),
          ],
        ];
        const results = yield* Effect.forEach(
          cases,
          ([params]) =>
            Effect.map(call(`${SNAPSHOTS}${params}`), (response) => ({
              params,
              ...response,
            })),
          { concurrency: "unbounded" },
        );
        expect(results).toEqual(
          cases.map(([params, body]) => ({ params, status: 400, body })),
        );
      }),
    );

    it.effect("404s a range past the last block", () =>
      Effect.gen(function* test() {
        const { status, body } = yield* call(
          `${SNAPSHOTS}?source=blob_v2&start_blob_key=0&end_blob_key=2`,
        );
        expect(status).toBe(404);
        expect(body).toMatchObject({ detail: "Block index out of range" });
      }),
    );
  });

  describe("session recording snapshots API: access", () => {
    it.effect("404s an unknown or invalid session, 403s another project", () =>
      Effect.gen(function* test() {
        const unknown = yield* call("/1/session_recordings/nope/snapshots");
        expect(unknown).toEqual({
          status: 404,
          body: {
            type: "invalid_request",
            code: "not_found",
            detail: "Recording not found",
            attr: null,
          },
        });
        expect(
          (yield* call("/1/session_recordings/a.b/snapshots")).status,
        ).toBe(404);
        expect((yield* call("/2/session_recordings/s1/snapshots")).status).toBe(
          403,
        );
      }),
    );

    it.effect("needs a key", () =>
      Effect.gen(function* test() {
        const { status, body } = yield* call(SNAPSHOTS, null);
        expect(status).toBe(401);
        expect(body).toMatchObject({ code: "not_authenticated" });
      }),
    );

    it.effect("stores a retried /s/ request once and serves it back", () =>
      Effect.gen(function* test() {
        const body = JSON.stringify([
          {
            uuid: "0193f6d2-7c1e-7000-8000-0000000000e2",
            event: "$snapshot",
            offset: 25,
            properties: {
              token: "phc_test",
              distinct_id: "user-1",
              $session_id: "e2e",
              $window_id: "w9",
              $snapshot_data: [
                { type: 4, timestamp: 1_765_000_000_100 },
                { type: 2, timestamp: 1_765_000_000_200 },
              ],
            },
          },
        ]);
        const send = () =>
          app.call(
            "/s/",
            { method: "POST", body },
            { database: adminLayer, replays },
          );
        expect((yield* send()).status).toBe(200);
        expect((yield* send()).status).toBe(200);
        const keys = [...bucket.objects.keys()].filter((key) =>
          key.startsWith("p/1/s/e2e/"),
        );
        expect(keys).toEqual([
          "p/1/s/e2e/1765000000100-1765000000200-0193f6d2-7c1e-7000-8000-0000000000e2-7414d671acece2afa23062e2ae8044265133b5bcb02f3c742a56fd300b485b93.88.jsonl.gz",
        ]);
        const sources = yield* call(
          "/@current/session_recordings/e2e/snapshots",
        );
        expect(sources.body).toMatchObject(
          listing([source(0, 1_765_000_000_100, 1_765_000_000_200)]),
        );
        const blocks = yield* request(
          "/1/session_recordings/e2e/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=0",
        );
        expect(blocks.text).toBe(
          '["w9",{"type":4,"timestamp":1765000000100}]\n["w9",{"type":2,"timestamp":1765000000200}]',
        );
      }),
    );
  });

  describe("session recording API", () => {
    it.effect("times a recording by rrweb, not by its $snapshot events", () =>
      Effect.gen(function* test() {
        const { body } = yield* call("/1/session_recordings/s1/");
        expect(body).toMatchObject({
          start_time: postHogIsoAt(1000),
          end_time: postHogIsoAt(3000),
          recording_duration: 2,
        });
      }),
    );

    it.effect("404s an unknown recording and refuses other methods", () =>
      Effect.gen(function* test() {
        expect((yield* call("/1/session_recordings/nope")).status).toBe(404);
        const response = yield* app.call(
          "/api/projects/1/session_recordings/s1",
          { method: "POST", headers: { authorization: `Bearer ${KEY}` } },
          { database: adminLayer, replays },
        );
        expect(response.status).toBe(405);
      }),
    );

    it.effect(
      "queues an erasure for blocks stored while their recording was deleted",
      () =>
        Effect.gen(function* test() {
          const context = yield* Effect.context<app.TestApp>();
          bucket.control.beforePut = () => {
            bucket.control.beforePut = undefined;
            return Effect.runPromiseWith(context)(
              query(
                "insert into replay_erasures (project_id, session_id) values (1, 'late')",
              ).pipe(Effect.asVoid, Effect.provide(adminLayer)),
            );
          };
          yield* Effect.provide(
            write([snapshot("late", "w1", [1000, 2000])]),
            sinkLayer,
          );
          expect(
            yield* query("select session_id as id from replay_erasures"),
          ).toEqual([{ id: "late" }]);
          expect((yield* call("/1/session_recordings/late/")).status).toBe(404);
        }),
    );

    it.effect(
      "queues an erasure again for blocks stored after their recording's delete finished",
      () =>
        Effect.gen(function* test() {
          const context = yield* Effect.context<app.TestApp>();
          bucket.control.beforePut = () => {
            bucket.control.beforePut = undefined;
            return Effect.runPromiseWith(context)(deleteAgain);
          };
          yield* Effect.provide(
            write([snapshot("again", "w1", [1000, 2000])]),
            sinkLayer,
          );
          expect(
            yield* query(
              "select session_id as id from replay_erasures where erased_at is null",
            ),
          ).toEqual([{ id: "again" }]);
        }),
    );
  });
});
