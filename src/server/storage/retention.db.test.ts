import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  ProjectedStream,
  sentRows,
  resetSentRows,
} from "../testing/projected-stream.ts";
import {
  DAY,
  NOW,
  daysAgo,
  retain,
  pageview,
  recording,
} from "../testing/retention-input.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";
import { RETENTION_LIMITS, enforceRetention } from "./retention.ts";
import {
  SymbolStore,
  bucketSymbolStore,
  indexKey,
  symbolSetKey,
} from "./symbol-store.ts";

const bucket = memoryBucket();
const replays = Layer.succeed(ReplayStore, bucketReplayStore(bucket));
const symbolBucket = memoryBucket();
const services = Layer.mergeAll(
  ProjectedStream.pipe(
    Layer.provide(WebCryptoLayer),
    Layer.provide(Layer.merge(adminLayer, replays)),
  ),
  replays,
  Layer.succeed(SymbolStore, bucketSymbolStore(symbolBucket)),
  adminLayer,
);

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const sessionsOf = (projectId: number) =>
  Effect.map(
    query<{ session_id: string }>(
      `select session_id from session_recordings where project_id = ${projectId} order by session_id`,
    ),
    (rows) => rows.map((row) => row.session_id),
  );

const blockSessionsOf = (projectId: number) =>
  Effect.map(
    query<{ session_id: string }>(
      `select distinct session_id from session_recording_blocks where project_id = ${projectId} order by session_id`,
    ),
    (rows) => rows.map((row) => row.session_id),
  );

const objectSessionsOf = (projectId: number): string[] =>
  [
    ...new Set(
      [...bucket.objects.keys()]
        .filter((key) => key.startsWith(`p/${projectId}/s/`))
        .map((key) => key.split("/")[3] ?? ""),
    ),
  ].toSorted();

const eventAgesOf = (projectId: number) =>
  Effect.gen(function* () {
    const [row] = yield* query<{ cutoff: number }>(
      `select (extract(epoch from expired_before)*1000)::float8 as cutoff from basin_retention where project_id=${projectId}`,
    );
    if (!row) {
      throw new Error("no retention watermark");
    }
    return sentRows
      .filter(
        (item) =>
          item.kind === "event" &&
          item.project_id === projectId &&
          Date.parse(item.timestamp) >= row.cutoff,
      )
      .map((item) => (NOW.getTime() - Date.parse(item.timestamp)) / DAY)
      .toSorted((left, right) => right - left);
  });

let setCounter = 0;
const symbolSetWith = (
  projectId: number,
  ref: string,
  ages: { readonly used: number | null; readonly created: number },
) =>
  Effect.gen(function* writeSymbolSet() {
    setCounter += 1;
    const key = symbolSetKey(
      projectId,
      `0193f6d2-7c1e-7000-8000-${String(setCounter).padStart(12, "0")}`,
    );
    const used = ages.used === null ? "null" : `'${daysAgo(ages.used)}'`;
    yield* query(
      `insert into error_tracking_symbol_sets
        (project_id, ref, storage_key, content_hash, last_used, created_at)
        values (${projectId}, '${ref}', '${key}', 'hash', ${used}, '${daysAgo(ages.created)}')`,
    );
    yield* symbolBucket.put(key, "symbol set");
    yield* symbolBucket.put(indexKey(key), "{}");
  });

const symbolSetsOf = (projectId: number) =>
  Effect.map(
    query<{ ref: string }>(
      `select ref from error_tracking_symbol_sets where project_id = ${projectId} order by ref`,
    ),
    (rows) => rows.map((row) => row.ref),
  );

const symbolObjectCount = (): number => symbolBucket.objects.size;

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    bucket.objects.clear();
    symbolBucket.objects.clear();
    symbolBucket.control.failing = false;
    symbolBucket.calls.deletes.length = 0;
    bucket.control.failing = false;
    bucket.calls.deletes.length = 0;
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, error_tracking_symbol_sets, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, event_retention_days, replay_retention_days, settings) values ('phc_one', 'one', 365, 30, jsonb_build_object('session_recording_opt_in', true)), ('phc_two', 'two', 2558, 90, jsonb_build_object('session_recording_opt_in', true))",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(services, { excludeTestServices: true })((it) => {
  describe("retention", () => {
    it.effect(
      "reserves cleanup for later projects and rotates on the next tick",
      () =>
        Effect.gen(function* () {
          yield* recording("phc_one", "first", 91);
          yield* recording("phc_two", "second", 91);
          const limits = { ...RETENTION_LIMITS, replayR2Calls: 2 };
          expect((yield* retain(limits)).recordings).toBe(2);
          expect(objectSessionsOf(1)).toEqual([]);
          expect(objectSessionsOf(2)).toEqual(["second"]);
          yield* recording("phc_one", "another", 91);
          yield* recording("phc_two", "third", 91);
          const next = yield* enforceRetention(
            new Date(NOW.getTime() + 900_000),
            limits,
          );
          expect(next.erasedRecordings).toBe(1);
          expect(next.recordings).toBe(2);
          expect(objectSessionsOf(2)).toEqual([]);
          expect(objectSessionsOf(1)).toEqual(["another"]);
        }),
    );
    it.effect(
      "deletes each project's recordings received before its replay retention, with their blocks and objects",
      () =>
        Effect.gen(function* test() {
          yield* recording("phc_one", "old", 31);
          yield* recording("phc_one", "edge", 30);
          yield* recording("phc_one", "new", 29);
          yield* recording("phc_two", "old", 60);
          yield* recording("phc_two", "older", 91);
          expect(yield* retain()).toEqual({
            erasedRecordings: 0,
            recordings: 2,
            replayObjects: 4,
            symbolSets: 0,
          });
          expect(yield* sessionsOf(1)).toEqual(["edge", "new"]);
          expect(yield* blockSessionsOf(1)).toEqual(["edge", "new"]);
          expect(objectSessionsOf(1)).toEqual(["edge", "new"]);
          expect(yield* sessionsOf(2)).toEqual(["old"]);
          expect(yield* blockSessionsOf(2)).toEqual(["old"]);
          expect(objectSessionsOf(2)).toEqual(["old"]);
          expect(bucket.calls.deletes).toEqual([2, 2]);
        }),
    );

    it.effect("expires a recording by the retention it was stored with", () =>
      Effect.gen(function* test() {
        yield* query(
          "update projects set replay_retention_days = 90 where token = 'phc_one'",
        );
        yield* recording("phc_one", "stored-long", 60);
        yield* query(
          "update projects set replay_retention_days = 30 where token = 'phc_one'",
        );
        yield* retain();
        expect(yield* sessionsOf(1)).toEqual(["stored-long"]);
      }),
    );

    it.effect(
      "goes by the day a recording started, as PostHog and the API's expiry do",
      () =>
        Effect.gen(function* test() {
          yield* recording("phc_one", "late", 1);
          yield* recording("phc_one", "stored-long-ago", 1);
          yield* query(
            `update session_recordings set first_timestamp = '${daysAgo(400)}', last_timestamp = '${daysAgo(400)}' where session_id = 'late'`,
          );
          yield* query(
            `update session_recordings set created_at = '${daysAgo(400)}' where session_id = 'stored-long-ago'`,
          );
          yield* retain();
          expect(yield* sessionsOf(1)).toEqual(["stored-long-ago"]);
        }),
    );

    it.effect(
      "hides events older than each project's event retention, and nothing else",
      () =>
        Effect.gen(function* test() {
          yield* pageview("phc_one", 366);
          yield* pageview("phc_one", 364);
          yield* pageview("phc_two", 366);
          yield* pageview("phc_two", 2559);
          yield* retain();
          expect(yield* eventAgesOf(1)).toEqual([364]);
          expect(yield* eventAgesOf(2)).toEqual([366]);
        }),
    );

    it.effect(
      "keeps the files queued when R2 fails, so the next run deletes them, and still advances event retention",
      () =>
        Effect.gen(function* test() {
          yield* recording("phc_one", "old", 31);
          yield* pageview("phc_one", 366);
          bucket.control.failing = true;
          expect(yield* retain()).toMatchObject({ recordings: 1 });
          expect(yield* eventAgesOf(1)).toEqual([]);
          bucket.control.failing = false;
          expect(yield* sessionsOf(1)).toEqual([]);
          expect(objectSessionsOf(1)).toEqual(["old"]);
          expect((yield* retain()).erasedRecordings).toBe(1);
          expect(objectSessionsOf(1)).toEqual([]);
        }),
    );

    it.effect(
      "deletes symbol sets unused for 30 days, and never-used ones uploaded over 30 days ago, with their objects",
      () =>
        Effect.gen(function* test() {
          yield* symbolSetWith(1, "used-31", { used: 31, created: 100 });
          yield* symbolSetWith(1, "used-30", { used: 30, created: 100 });
          yield* symbolSetWith(1, "used-1", { used: 1, created: 100 });
          yield* symbolSetWith(1, "unused-31", { used: null, created: 31 });
          yield* symbolSetWith(1, "unused-29", { used: null, created: 29 });
          yield* symbolSetWith(2, "used-40", { used: 40, created: 40 });
          expect((yield* retain()).symbolSets).toBe(3);
          expect(yield* symbolSetsOf(1)).toEqual([
            "unused-29",
            "used-1",
            "used-30",
          ]);
          expect(yield* symbolSetsOf(2)).toEqual([]);
          expect(symbolObjectCount()).toBe(6);
          const kept = yield* query<{ key: string }>(
            "select storage_key as key from error_tracking_symbol_sets",
          );
          for (const { key } of kept) {
            expect(symbolBucket.objects.has(key)).toBe(true);
            expect(symbolBucket.objects.has(indexKey(key))).toBe(true);
          }
        }),
    );

    it.effect(
      "keeps symbol sets when R2 fails, so the next run deletes them, without holding up the rest",
      () =>
        Effect.gen(function* test() {
          yield* symbolSetWith(1, "old", { used: 31, created: 100 });
          yield* recording("phc_one", "old", 31);
          symbolBucket.control.failing = true;
          expect(yield* retain()).toMatchObject({
            recordings: 1,
            symbolSets: 0,
          });
          symbolBucket.control.failing = false;
          expect(yield* symbolSetsOf(1)).toHaveLength(1);
          expect(symbolObjectCount()).toBe(2);
          expect((yield* retain()).symbolSets).toBe(1);
          expect(yield* symbolSetsOf(1)).toEqual([]);
          expect(symbolObjectCount()).toBe(0);
        }),
    );

    it.effect("deletes every expired recording that its R2 calls reach", () =>
      Effect.gen(function* test() {
        const sessions = Array.from(
          { length: 7 },
          (_item, index) => `s${index}`,
        );
        yield* Effect.forEach(sessions, (sessionId) =>
          recording("phc_one", sessionId, 40),
        );
        yield* recording("phc_two", "other", 91);
        const limits = {
          ...RETENTION_LIMITS,
          recordingsPerBatch: 5,
          replayR2Calls: 5,
        };
        expect(yield* retain(limits)).toMatchObject({ recordings: 8 });
        expect(objectSessionsOf(1)).toHaveLength(4);
        while ((yield* retain(limits)).erasedRecordings > 0) {
          expect(bucket.calls.deletes.length).toBeLessThan(10);
        }
        expect(objectSessionsOf(1)).toEqual([]);
        expect(objectSessionsOf(2)).toEqual([]);
      }),
    );

    it.effect("stops at the run's limit and carries on next run", () =>
      Effect.gen(function* test() {
        yield* Effect.forEach(["a", "b", "c", "d", "e"], (sessionId) =>
          recording("phc_one", sessionId, 40),
        );
        yield* Effect.forEach([400, 401, 402], (days) =>
          pageview("phc_one", days),
        );
        yield* Effect.forEach(["a", "b", "c", "d", "e"], (ref) =>
          symbolSetWith(1, ref, { used: 40, created: 50 }),
        );
        const limits = {
          ...RETENTION_LIMITS,
          recordingsPerBatch: 2,
          replayR2Calls: 5,
          symbolSetsPerBatch: 2,
          symbolSetsPerRun: 3,
        };
        expect(yield* retain(limits)).toEqual({
          erasedRecordings: 0,
          recordings: 5,
          replayObjects: 6,
          symbolSets: 3,
        });
        const queued = query(
          "select count(*)::int as pending from replay_erasures where project_id=1 and erased_at is null",
        );
        expect(yield* queued).toEqual([{ pending: 2 }]);
        expect(objectSessionsOf(1)).toHaveLength(2);
        expect(yield* symbolSetsOf(1)).toHaveLength(2);
        expect(symbolBucket.calls.deletes).toEqual([4, 2]);
        expect(yield* retain(limits)).toEqual({
          erasedRecordings: 2,
          recordings: 0,
          replayObjects: 0,
          symbolSets: 2,
        });
        expect(yield* queued).toEqual([{ pending: 0 }]);
        expect(yield* retain(limits)).toMatchObject({
          erasedRecordings: 0,
          recordings: 0,
          replayObjects: 0,
        });
        expect(yield* symbolSetsOf(1)).toEqual([]);
        expect(symbolObjectCount()).toBe(0);
        expect(yield* sessionsOf(1)).toEqual([]);
        expect(objectSessionsOf(1)).toEqual([]);
        expect(yield* eventAgesOf(1)).toEqual([]);
      }),
    );

    it.effect("hides every expired event of each project in one run", () =>
      Effect.gen(function* test() {
        yield* Effect.forEach([370, 380, 390, 400], (days) =>
          pageview("phc_one", days),
        );
        yield* pageview("phc_two", 2600);
        yield* retain();
        expect(yield* eventAgesOf(1)).toEqual([]);
        expect(yield* eventAgesOf(2)).toEqual([]);
      }),
    );

    it.effect(
      "keeps a recording's files queued when they outnumber one run's R2 calls until they are all gone",
      () =>
        Effect.gen(function* test() {
          yield* recording("phc_one", "big", 40);
          yield* recording("phc_one", "small", 35);
          const small = Layer.succeed(
            ReplayStore,
            bucketReplayStore(bucket, 1000, 1),
          );
          const first = yield* retain({
            ...RETENTION_LIMITS,
            replayR2Calls: 2,
          }).pipe(Effect.provide(small));
          expect(first).toMatchObject({ recordings: 2, replayObjects: 1 });
          expect(objectSessionsOf(1)).toEqual(["big", "small"]);
          expect(yield* retain()).toMatchObject({ erasedRecordings: 2 });
          expect(yield* sessionsOf(1)).toEqual([]);
          expect(objectSessionsOf(1)).toEqual([]);
        }),
    );
  });
});
