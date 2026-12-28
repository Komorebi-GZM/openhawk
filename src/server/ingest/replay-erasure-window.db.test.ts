import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Duration, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import { postgresDatabase } from "../../db/database.ts";
import { Recordings } from "../../recordings/recordings.ts";
import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { eraseReplays } from "../storage/replay-erasures.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { commitPage } from "../testing/commit-page.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { TOKEN_CACHE_LIMITS, makeTokenCache } from "./token-authority.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const block = (seqNo: number) => {
  const at = new Date(Date.now() + seqNo).toISOString();
  return {
    event: "$snapshot",
    token: "phc_one",
    uuid: `0193f6d2-7c1e-7000-8000-${String(seqNo).padStart(12, "0")}`,
    timestamp: at,
    receivedAt: at,
    distinctId: "u",
    properties: {
      $session_id: "s1",
      $snapshot_data: [
        { timestamp: Date.parse(at), type: 3, data: { source: 1 } },
      ],
    },
  };
};

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_retention, basin_erasure, projects restart identity cascade",
    );
    yield* query(
      `insert into projects (token, name, settings) values ('phc_one', 'one', '{"session_recording_opt_in": true}'::jsonb)`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

const tick = (ms: number) => TestClock.adjust(Duration.millis(ms));

layer(adminLayer)("bytes staged inside the erasure-cache window", (it) => {
  it.effect(
    "are swept after a late block or the SDK's retry reopens the tombstone",
    () =>
      Effect.gen(function* test() {
        const sql = yield* PgClient.PgClient;
        const bucket = memoryBucket();
        const replays = bucketReplayStore(bucket);
        const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
        const stream: { fail: boolean; rows: StreamRecord[] } = {
          fail: false,
          rows: [],
        };
        const sink = pipelineEventSink(
          {
            database: postgresDatabase(Layer.succeed(PgClient.PgClient, sql)),
            tokens: authority,
          },
          pipelineEventStream({
            send(batch) {
              if (stream.fail) {
                return Promise.reject(new Error("Too many subrequests."));
              }
              stream.rows.push(...structuredClone(batch));
              return Promise.resolve();
            },
          }),
          replays,
        );
        let offset = 0;
        const fold = Effect.gen(function* () {
          const rows = stream.rows.splice(0);
          if (rows.length === 0) {
            return;
          }
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`create temporary table basin_cursor (like public.basin_cursor including all) on commit drop`;
              yield* commitPage(sql, null, {
                next: {
                  table: "test-stream",
                  parent: "1",
                  child: null,
                  offset: offset++,
                },
                rows,
              });
            }),
          );
        }).pipe(Effect.provide(WebCryptoLayer));
        const sweep = Effect.gen(function* () {
          const firstPage = undefined;
          const jobs = yield* (yield* Recordings).pendingErasures({
            limit: 100,
            after: firstPage,
            skipProjects: [],
          });
          return yield* eraseReplays(replays, jobs);
        });
        const tombstone = () =>
          query<{ open: boolean; generation: number }>(
            "select erased_at is null as open, generation from replay_erasures where project_id=1 and session_id='s1'",
          );

        yield* sink.write([block(1)], { replay: true });
        yield* fold;
        expect(bucket.objects.size).toBe(1);
        yield* query(
          "insert into replay_erasures (project_id, session_id) values (1, 's1')",
        );
        yield* sweep;
        expect(bucket.objects.size).toBe(0);
        expect(yield* tombstone()).toEqual([{ open: false, generation: 0 }]);

        yield* tick(10_000);
        yield* sink.write([block(2)], { replay: true });
        expect(bucket.objects.size).toBe(1);
        yield* fold;
        expect(yield* tombstone()).toEqual([{ open: true, generation: 1 }]);
        yield* sweep;
        expect(bucket.objects.size).toBe(0);
        expect(yield* tombstone()).toEqual([{ open: false, generation: 1 }]);

        stream.fail = true;
        const failed = block(3);
        yield* Effect.flip(sink.write([failed], { replay: true }));
        expect(bucket.objects.size).toBe(1);
        expect(yield* tombstone()).toEqual([{ open: false, generation: 1 }]);
        stream.fail = false;
        yield* tick(30_000);
        yield* sink.write([failed], { replay: true });
        expect(bucket.objects.size).toBe(1);
        expect(stream.rows.map((row) => row.distinct_id)).toEqual(["$cleanup"]);
        yield* fold;
        expect(yield* tombstone()).toEqual([{ open: true, generation: 2 }]);
        yield* sweep;
        expect(bucket.objects.size).toBe(0);
      }),
  );
});
