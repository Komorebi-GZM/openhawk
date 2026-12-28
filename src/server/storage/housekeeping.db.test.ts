import { expect } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { Recordings } from "../../recordings/recordings.ts";
import { foldedApi } from "../testing/captured.ts";
import {
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";
import { ERASURE_LANDING_MS } from "./replay-erasures.ts";
import { bucketReplayStore, ReplayStore } from "./replay-store.ts";
import { enforceRetention } from "./retention.ts";
import {
  bucketSymbolStore,
  indexKey,
  SymbolStore,
  symbolSetKey,
} from "./symbol-store.ts";

const DAY_MS = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const symbolKey = (index: number) =>
  symbolSetKey(1, `0193f6d2-7c1e-7000-8000-00000000000${index}`);

const started = Effect.gen(function* () {
  yield* addProject("phc_a", { settings: { session_recording_opt_in: true } });
  const replays = memoryBucket();
  const symbols = memoryBucket();
  const store = bucketReplayStore(replays);
  const api = yield* foldedApi(store);
  return {
    replays,
    symbols,
    fold: api.fold,
    record: (sessionId: string) =>
      Effect.map(
        api.call("/s/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify([
            {
              event: "$snapshot",
              properties: {
                token: "phc_a",
                distinct_id: "ann",
                $session_id: sessionId,
                $window_id: sessionId,
                $snapshot_data: [{ type: 3, data: {}, timestamp: Date.now() }],
              },
            },
          ]),
        }),
        ({ status }) => {
          expect(status).toBe(200);
        },
      ),
    objects: () =>
      [
        ...new Set(
          [...replays.objects.keys()].map((key) => key.split("/")[3] ?? ""),
        ),
      ].toSorted(),
    retain: Effect.suspend(() => enforceRetention(new Date())).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ReplayStore, store),
          Layer.succeed(SymbolStore, bucketSymbolStore(symbols)),
        ),
      ),
    ),
  };
});

onEachDatabase("Housekeeping", (it) => {
  it.effect("deletes expired recordings and keeps the rest", () =>
    Effect.gen(function* () {
      const { fold, objects, record, retain } = yield* started;
      yield* record("old");
      yield* record("new");
      yield* fold;
      expect(objects()).toEqual(["new", "old"]);
      yield* portableSql(
        `update session_recordings set first_timestamp = '${ago(32 * DAY_MS)}' where session_id = 'old'`,
      );
      expect(yield* retain).toMatchObject({ recordings: 1, replayObjects: 1 });
      expect(objects()).toEqual(["new"]);
      expect(
        yield* portableSql("select session_id from session_recordings"),
      ).toEqual([{ session_id: "new" }]);
      expect(yield* retain).toMatchObject({ recordings: 0, replayObjects: 0 });
    }),
  );

  it.effect(
    "keeps an expired recording whose retention grew before it was deleted",
    () =>
      Effect.gen(function* () {
        const { fold, objects, record, retain } = yield* started;
        yield* record("grown");
        yield* fold;
        yield* portableSql(
          `update session_recordings set first_timestamp = '${ago(32 * DAY_MS)}'`,
        );
        const recordings = yield* Recordings;
        const database = yield* TestDatabase;
        const expired: typeof recordings.expired = (...asked) =>
          Effect.tap(recordings.expired(...asked), () =>
            Effect.orDie(
              portableSql(
                "update session_recordings set retention_period_days = 90",
              ).pipe(Effect.provideService(TestDatabase, database)),
            ),
          );
        expect(
          yield* Effect.provideService(retain, Recordings, {
            ...recordings,
            expired,
          }),
        ).toMatchObject({ recordings: 0, replayObjects: 0 });
        expect(objects()).toEqual(["grown"]);
        expect(
          yield* portableSql("select session_id from session_recordings"),
        ).toEqual([{ session_id: "grown" }]);
        expect(
          yield* portableSql("select session_id from session_recording_blocks"),
        ).toEqual([{ session_id: "grown" }]);
        expect(
          yield* portableSql("select session_id from replay_erasures"),
        ).toEqual([]);
      }),
  );

  it.effect(
    "finishes an erasure, then deletes what landed after it closed",
    () =>
      Effect.gen(function* () {
        const { objects, record, replays, retain } = yield* started;
        yield* record("gone");
        const [late] = [...replays.objects];
        yield* portableSql(
          "insert into replay_erasures (project_id, session_id) values (1, 'gone')",
        );
        expect(yield* retain).toMatchObject({ erasedRecordings: 1 });
        expect(objects()).toEqual([]);
        if (late !== undefined) {
          replays.objects.set(...late);
        }
        yield* retain;
        expect(objects()).toEqual(["gone"]);
        yield* portableSql(
          `update replay_erasures set erased_at = '${ago(ERASURE_LANDING_MS + 1000)}'`,
        );
        yield* retain;
        expect(objects()).toEqual([]);
        expect(
          yield* portableSql(
            "select session_id from replay_erasures where resweep_done_at is not null",
          ),
        ).toEqual([{ session_id: "gone" }]);
      }),
  );

  it.effect("deletes unused symbol sets and their files", () =>
    Effect.gen(function* () {
      const { retain, symbols } = yield* started;
      yield* portableSql(`insert into error_tracking_symbol_sets
        (project_id, ref, storage_key, content_hash, created_at) values
        (1, 'unused', '${symbolKey(1)}', 'h', '${ago(31 * DAY_MS)}'),
        (1, 'recent', '${symbolKey(2)}', 'h', '${ago(DAY_MS)}')`);
      for (const each of [symbolKey(1), symbolKey(2)]) {
        symbols.objects.set(each, "symbols");
        symbols.objects.set(indexKey(each), "{}");
      }
      expect(yield* retain).toMatchObject({ symbolSets: 1 });
      expect(
        yield* portableSql("select ref from error_tracking_symbol_sets"),
      ).toEqual([{ ref: "recent" }]);
      expect([...symbols.objects.keys()].toSorted()).toEqual(
        [symbolKey(2), indexKey(symbolKey(2))].toSorted(),
      );
    }),
  );

  it.effect("moves the date before which events are gone forward only", () =>
    Effect.gen(function* () {
      const { retain } = yield* started;
      const floor = Effect.map(
        portableSql("select expired_before from basin_retention"),
        (rows) => JSON.stringify(rows),
      );
      yield* portableSql("update projects set event_retention_days = 30");
      yield* retain;
      const first = yield* floor;
      expect(first).toContain(ago(30 * DAY_MS).slice(0, 10));
      yield* portableSql("update projects set event_retention_days = 300");
      yield* retain;
      expect(yield* floor).toBe(first);
    }),
  );
});
