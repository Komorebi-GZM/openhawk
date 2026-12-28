import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import { postgresDatabase } from "../../db/database.ts";
import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { call, testApp } from "../testing/app.ts";
import { commitPage } from "../testing/commit-page.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { projectDeletes } from "../testing/projects.ts";
import { testDatabaseLayer } from "../testing/test-database.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";

const db = testDatabaseLayer(1).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);

layer(Layer.mergeAll(db, WebCryptoLayer, testApp), {
  excludeTestServices: true,
})("Basin capture and projection", (it) => {
  it.effect(
    "SDK routes work on a read-only connection before an idempotent PG projection",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const token = "phc_basin_route_test";
        const [project] = yield* sql<{
          id: number;
        }>`insert into projects(token,name,settings) values(${token},'capture route','{"session_recording_opt_in":true}'::jsonb) returning id::int`;
        if (!project) {
          return yield* Effect.die("Missing fixture project");
        }
        const projectId = project.id;
        const bucket = memoryBucket();
        const replays = bucketReplayStore(bucket);
        const rows: StreamRecord[] = [];
        const database = postgresDatabase(
          Layer.succeed(PgClient.PgClient, sql),
        );
        const sink = pipelineEventSink(
          { database, tokens: freshTokens() },
          pipelineEventStream({
            send(batch) {
              rows.push(...structuredClone(batch));
              return Promise.resolve();
            },
          }),
          replays,
        );
        const post = (path: string, body: object) =>
          call(
            path,
            { method: "POST", body: JSON.stringify(body) },
            { database, sink, replays },
          );
        const event = (index: number, name: string, properties: object) => ({
          uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
          event: name,
          properties: { token, distinct_id: "customer-1", ...properties },
        });
        const next = {
          table: "pipeline-test",
          parent: "1",
          child: null,
          offset: 0,
        };
        const counts = sql`select
       (select count(*)::int from persons where project_id=${projectId}) people,
       (select count(*)::int from person_distinct_ids where project_id=${projectId}) ids,
       (select count(*)::int from groups where project_id=${projectId}) teams,
       (select coalesce(sum(occurrences),0)::int from error_issues where project_id=${projectId}) issues,
       (select coalesce(sum(count),0)::int from event_counts where project_id=${projectId}) total,
       (select count(*)::int from basin_receipts where project_id=${projectId}) claims,
       (select count(*)::int from session_recordings where project_id=${projectId}) sessions,
       (select count(*)::int from session_recording_blocks where project_id=${projectId}) blocks,
       (select count(*)::int from project_arrivals where project_id=${projectId}) arrivals`;
        return yield* Effect.gen(function* () {
          yield* sql`create temporary table basin_cursor (like public.basin_cursor including all)`;
          yield* sql`insert into group_type_mappings(project_id,group_type_index,group_type,created_at,assigned_at) values(${projectId},2,'company',now(),now()-interval '1 day')`;
          yield* sql`set default_transaction_read_only=on`;
          yield* Effect.gen(function* () {
            expect(yield* sql`show transaction_read_only`).toEqual([
              { transaction_read_only: "on" },
            ]);
            expect(
              (yield* post("/flags/", { token, distinct_id: "customer-1" }))
                .status,
            ).toBe(200);
            expect(
              (yield* post("/batch/", {
                api_key: token,
                batch: [
                  event(1, "$identify", {
                    $anon_distinct_id: "anon-1",
                    $groups: { company: "acme", unmapped: "other" },
                    channel: "partner",
                    items: "3",
                    $set: { plan: "pro" },
                  }),
                  event(2, "$groupidentify", {
                    $group_type: "company",
                    $group_key: "acme",
                    $group_set: { size: 7 },
                  }),
                  event(3, "$exception", {
                    $exception_list: [{ type: "Error", value: "synthetic" }],
                  }),
                ],
              })).status,
            ).toBe(200);
            expect(
              (yield* post(
                "/s/",
                event(4, "$snapshot", {
                  $session_id: "session-1",
                  $snapshot_data: [{ timestamp: Date.now(), data: "raw-only" }],
                }),
              )).status,
            ).toBe(200);
            expect(yield* sql`show transaction_read_only`).toEqual([
              { transaction_read_only: "on" },
            ]);
            expect(yield* counts).toEqual([
              {
                people: 0,
                ids: 0,
                teams: 0,
                issues: 0,
                total: 0,
                claims: 0,
                sessions: 0,
                blocks: 0,
                arrivals: 0,
              },
            ]);
          }).pipe(
            Effect.ensuring(
              sql`set default_transaction_read_only=off`.pipe(Effect.orDie),
            ),
          );
          expect(rows.map((row) => row.event)).toEqual([
            "$identify",
            "$groupidentify",
            "$exception",
            "$recording_info",
          ]);
          expect(bucket.objects.size).toBe(1);
          expect(JSON.stringify(rows)).not.toContain("raw-only");
          expect(yield* commitPage(sql, null, { next, rows })).toBe(true);
          expect(yield* commitPage(sql, null, { next, rows })).toBe(false);
          expect(
            yield* commitPage(sql, next, {
              next: { ...next, parent: "2" },
              rows,
            }),
          ).toBe(true);
          expect(yield* counts).toEqual([
            {
              people: 1,
              ids: 2,
              teams: 1,
              issues: 1,
              total: 3,
              claims: 3,
              sessions: 1,
              blocks: 1,
              arrivals: 1,
            },
          ]);
          expect(
            yield* sql`select properties->>'plan' as plan from persons where project_id=${projectId}`,
          ).toEqual([{ plan: "pro" }]);
          expect(
            yield* sql`select group_properties->>'size' as size from groups where project_id=${projectId}`,
          ).toEqual([{ size: "7" }]);
          expect(
            yield* sql`select fingerprint from error_issues where project_id=${projectId}`,
          ).toEqual([{ fingerprint: rows[2]?.fingerprint }]);
          expect(
            yield* sql`select object_key from session_recording_blocks where project_id=${projectId}`,
          ).toEqual([{ object_key: [...bucket.objects.keys()][0] }]);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* sql`drop table if exists pg_temp.basin_cursor`;
              yield* Effect.forEach(projectDeletes(projectId), (statement) =>
                sql.unsafe(statement),
              );
            }).pipe(Effect.orDie),
          ),
        );
      }),
  );
});
