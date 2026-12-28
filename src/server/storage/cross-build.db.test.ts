import { NodeServices } from "@effect/platform-node";
import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";

import { postgresDatabase } from "../../db/database.ts";
import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { commitPage } from "../testing/commit-page.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { projectDeletes } from "../testing/projects.ts";
import {
  buildTestBundle,
  CHECKOUT_SOURCE,
  symbolSet,
  throwFromCheckout,
} from "../testing/test-bundle.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";
import { makeSymbolCaches } from "./symbol-caches.ts";
import { bucketSymbolStore, symbolSetKey } from "./symbol-store.ts";

layer(Layer.mergeAll(adminLayer, NodeServices.layer), {
  excludeTestServices: true,
})("Cross-build issue grouping", (it) => {
  it.effect(
    "folds separately minified builds into one issue across fresh Workers, also with PostHog's other name for a chunk ID",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const rows: StreamRecord[] = [];
        const bucket = memoryBucket();
        const [project] = yield* sql<{
          id: number;
        }>`insert into projects(token,name) values ('phc_grouping','checkout') returning id::int`;
        if (!project) {
          throw new Error("Missing test project");
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "openhawk-errors-" }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.forEach(projectDeletes(project.id), (statement) =>
            sql.unsafe(statement),
          ).pipe(Effect.orDie),
        );
        const changed = `export function formatPrice(price: number): string { return price.toFixed(2); }\n${CHECKOUT_SOURCE}`;
        const builds = [
          { chunk: "checkout", source: CHECKOUT_SOURCE, chunkKey: "chunk_id" },
          { chunk: "next", source: changed, chunkKey: "chunk_id" },
          { chunk: "alias", source: changed, chunkKey: "chunkId" },
        ];
        for (const [index, { chunk, source, chunkKey }] of builds.entries()) {
          const id = `0193f6d2-7c1e-7000-8000-00000000000${index}`;
          const key = symbolSetKey(project.id, id);
          const build = yield* buildTestBundle(path.join(root, chunk), source);
          const frames = (yield* throwFromCheckout(build.script))
            .toReversed()
            .map((frame) => ({
              function: frame.function,
              lineno: frame.lineno,
              colno: frame.colno,
              platform: "web:javascript",
              in_app: true,
              filename: `https://shop.test/${chunk}.js`,
              [chunkKey]: chunk,
            }));
          expect(frames.length).toBeGreaterThan(0);
          yield* sql`insert into error_tracking_symbol_sets (id,project_id,ref,storage_key,content_hash) values (${id},${project.id},${chunk},${key},${chunk})`;
          yield* bucket.put(key, symbolSet(build.script, build.map));
          const now = new Date().toISOString();
          const event: IngestEvent = {
            token: "phc_grouping",
            uuid: id,
            event: "$exception",
            distinctId: "shopper",
            timestamp: now,
            receivedAt: now,
            properties: {
              $exception_list: [
                { type: "RangeError", stacktrace: { type: "raw", frames } },
              ],
            },
          };
          const sink = pipelineEventSink(
            {
              database: postgresDatabase(Layer.succeed(PgClient.PgClient, sql)),
              tokens: freshTokens(),
            },
            pipelineEventStream({
              send(batch) {
                rows.push(...batch);
                return Promise.resolve();
              },
            }),
            bucketReplayStore(memoryBucket()),
            { store: bucketSymbolStore(bucket), caches: makeSymbolCaches() },
          );
          yield* sink.write([event]);
        }
        expect(rows).toHaveLength(3);
        for (const row of rows) {
          expect(row.properties).toContain("priceWithTax");
          expect(row.fingerprint).toBeTruthy();
        }
        expect(new Set(rows.map((row) => row.fingerprint)).size).toBe(1);
        yield* sql`create temporary table basin_cursor (like public.basin_cursor including all)`;
        const next = {
          table: "cross-build",
          parent: "1",
          child: null,
          offset: 0,
        };
        yield* commitPage(sql, null, { next, rows }).pipe(
          Effect.ensuring(
            sql`drop table pg_temp.basin_cursor`.pipe(Effect.orDie),
          ),
        );
        expect(
          yield* sql`select fingerprint,occurrences::int as occurrences from error_issues where project_id=${project.id}`,
        ).toEqual([{ fingerprint: rows[0]?.fingerprint, occurrences: 3 }]);
      }).pipe(Effect.scoped, Effect.provide(WebCryptoLayer)),
  );
});
