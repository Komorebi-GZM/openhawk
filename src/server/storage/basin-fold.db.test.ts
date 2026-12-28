import { PgClient } from "@effect/sql-pg";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { commitPage } from "../testing/commit-page.ts";
import { eventColumns, foldLake, parquetFile } from "../testing/fold-lake.ts";
import { resetFold } from "../testing/fold-pages.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { stageReplay } from "../testing/stage-replay.ts";
import { consumePages, PAGE_ROWS } from "./basin-consumer-source.ts";
import type { Position } from "./basin-consumer-source.ts";
import { FoldPageStats, FoldTelemetry, observeSql } from "./fold-telemetry.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { toSnapshotChunks } from "./snapshots.ts";
import { REPLAY_CLEANUP } from "./stream-record.ts";

const sessions = new Map([
  [3, "s1"],
  [5, "s2"],
  [7, "s3"],
]);
const sessionAt = (index: number) => sessions.get(index) ?? null;

const now = "2026-12-07T12:00:00.000Z";
const recording = (session: string) => {
  const chunks = toSnapshotChunks(
    [
      {
        token: "token",
        uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
        event: "$snapshot",
        distinctId: "actor",
        timestamp: now,
        receivedAt: now,
        properties: {
          $session_id: session,
          $snapshot_data: [{ timestamp: Date.parse(now), data: "x" }],
        },
      },
    ],
    new Map([["token", 1]]),
  );
  return Effect.flatMap(
    stageReplay(bucketReplayStore(memoryBucket()), chunks),
    ([info]) =>
      info
        ? Effect.succeed(info)
        : Effect.die(new Error("no recording fixture")),
  );
};
const select = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    sql.unsafe<Record<string, unknown>>(text),
  );

const freshFold = Layer.effectDiscard(
  Effect.flatMap(PgClient.PgClient, resetFold),
);

describe("fold on Postgres", () => {
  layer(Layer.merge(adminLayer, WebCryptoLayer), {
    excludeTestServices: true,
  })((suite) => {
    suite.layer(freshFold, { buildPerTest: true })((it) => {
      it.effect(
        "quarantines a '{}' recording row and commits the rest of the page",
        () =>
          Effect.gen(function* test() {
            const good = yield* recording("s1");
            yield* select(
              "insert into replay_erasures(project_id,session_id,erased_at,generation) values (1,'s2',now(),0)",
            );
            const special = new Map([
              [3, JSON.stringify(good)],
              [5, "{}"],
              [7, REPLAY_CLEANUP],
            ]);
            const lake = yield* Effect.promise(() =>
              foldLake([
                [
                  parquetFile(10, {
                    ...eventColumns(0),
                    uuid: (index) =>
                      index === 3
                        ? good.uuid
                        : `0193f6d2-7c1e-7000-8000-${String(index + 1).padStart(12, "0")}`,
                    distinct_id: (index) =>
                      sessionAt(index) === null ? `actor${index}` : "actor",
                    kind: (index) =>
                      sessionAt(index) === null ? "event" : "recording",
                    event: (index) =>
                      sessionAt(index) === null ? "click" : "$recording_info",
                    session_id: sessionAt,
                    properties: (index) =>
                      special.get(index) ?? JSON.stringify({ value: index }),
                    timestamp: () => new Date(now),
                    received_at: () => new Date(now),
                  }),
                ],
              ]),
            );
            const summary = yield* Effect.flatMap(PgClient.PgClient, (sql) =>
              consumePages(
                lake.table,
                lake.metadata,
                null,
                { limit: PAGE_ROWS, budget: 320 },
                (expected, page) => commitPage(sql, expected, page),
              ),
            );
            expect(summary).toMatchObject({
              status: "caught up to pinned snapshot",
              rejected: 1,
            });
            const cursor = yield* select(
              "select state from basin_cursor where id=1",
            );
            expect(cursor[0]?.["state"]).toEqual({
              table: "fold",
              parent: "1",
              child: null,
              offset: 0,
            });
            const receipts = yield* select(
              "select count(*)::int as n from basin_receipts",
            );
            expect(receipts[0]?.["n"]).toBe(7);
            const blocks = yield* select(
              "select session_id from session_recording_blocks",
            );
            expect(blocks).toEqual([{ session_id: "s1" }]);
            const erasures = yield* select(
              "select session_id,erased_at,generation from replay_erasures",
            );
            expect(erasures).toEqual([
              { session_id: "s2", erased_at: null, generation: 1 },
            ]);
          }),
      );

      it.effect(
        "the same '{}' row inside a transaction blocks the page (baseline poison)",
        () =>
          Effect.gen(function* test() {
            const page = {
              next: { table: "fold", parent: "1", child: null, offset: 0 },
              rows: [
                {
                  project_id: 1,
                  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
                  event: "$recording_info",
                  distinct_id: "actor",
                  properties: "{}",
                  timestamp: now,
                  received_at: now,
                  session_id: "s2",
                  kind: "recording" as const,
                  request_index: 0,
                },
              ],
            };
            const exit = yield* Effect.exit(
              Effect.flatMap(PgClient.PgClient, (sql) =>
                commitPage(sql, null, page),
              ),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            const cursor = yield* select(
              "select count(*)::int as n from basin_cursor",
            );
            expect(cursor[0]?.["n"]).toBe(0);
          }),
      );

      it.effect(
        "counts statements, commits and openhawk_fold_page calls through the SQL tracer",
        () =>
          Effect.gen(function* test() {
            const lake = yield* Effect.promise(() =>
              foldLake([[parquetFile(3000, eventColumns(0))]]),
            );
            const telemetry = new FoldTelemetry();
            const fold = new FoldPageStats();
            telemetry.foldPage = fold;
            let cursor: Position | null = null;
            yield* observeSql(
              telemetry,
              Effect.flatMap(PgClient.PgClient, (sql) =>
                Effect.gen(function* () {
                  yield* sql`select 1`;
                  return yield* consumePages(
                    lake.table,
                    lake.metadata,
                    cursor,
                    { limit: PAGE_ROWS, budget: 320, probe: telemetry },
                    (expected, page) =>
                      Effect.tap(commitPage(sql, expected, page, fold), () =>
                        Effect.sync(() => {
                          cursor = page.next;
                        }),
                      ),
                  );
                }),
              ),
            );
            const report = telemetry.report();
            expect(report.commits).toBe(2);
            expect(report.statements).toBe(3);
            expect(report.fold_page).toMatchObject({
              function: "openhawk_fold_page",
              calls: 2,
              pages: 2,
              cas_lost: 0,
              failed: 0,
            });
            expect(report.first_statement_ms).not.toBeNull();
            expect(report.pool_wait_ms).toBeGreaterThanOrEqual(0);
            expect(report.statement_ms).toBeGreaterThan(0);
            expect(cursor).not.toBeNull();
          }),
      );
    });
  });
});
