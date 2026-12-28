import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import type { Blobs } from "./blobs.ts";
import {
  ERASURE_LANDING_MS,
  REPLAY_R2_CALLS,
  queueReplayErasures,
  resweepClosedErasures,
  sessionR2Calls,
} from "./replay-erasures.ts";
import {
  MAX_DELETED_OBJECTS,
  ReplayStore,
  ReplayStoreError,
  bucketReplayStore,
  chunkKey,
} from "./replay-store.ts";
import type { RetentionLimits } from "./retention.ts";
import { RETENTION_LIMITS, enforceRetention } from "./retention.ts";
import { SymbolStore, bucketSymbolStore } from "./symbol-store.ts";

const bucket = memoryBucket();
const store = bucketReplayStore(bucket);
const services = Layer.mergeAll(
  Layer.succeed(ReplayStore, store),
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
  adminLayer,
);

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const chunk = (sessionId: string, seqNo: number) => ({
  projectId: 1,
  sessionId,
  startMs: 1000 + seqNo,
  endMs: 2000 + seqNo,
  uuid: `0193f6d2-7c1e-7000-8000-${String(seqNo).padStart(12, "0")}`,
  body: `{"type":3,"n":${seqNo}}\n`,
});

const objectsOf = (sessionId: string) =>
  [...bucket.objects.keys()].filter((key) =>
    key.startsWith(`p/1/s/${sessionId}/`),
  );

const tombstone = (sessionId: string) =>
  query<{ closed: boolean; generation: number }>(
    `select erased_at is not null as closed, generation from replay_erasures where project_id=1 and session_id='${sessionId}'`,
  );

const run = (limits: Partial<RetentionLimits> = {}) =>
  enforceRetention(new Date(), { ...RETENTION_LIMITS, ...limits });

const swept = () =>
  Effect.map(
    query<{ id: string }>(
      "select session_id as id from replay_erasures where resweep_done_at is not null order by session_id",
    ),
    (rows) => rows.map((row) => row.id),
  );

const land = (ids: readonly string[]) =>
  query(
    `update replay_erasures set erased_at = erased_at - make_interval(secs => ${ERASURE_LANDING_MS / 1000 + 1}) where session_id in (${ids.map((id) => `'${id}'`).join(", ")})`,
  );

const eraseAndClose = (...ids: string[]) =>
  Effect.gen(function* () {
    for (const id of ids) {
      yield* store.put(chunk(id, 1));
    }
    yield* query(
      `insert into replay_erasures (project_id, session_id) values ${ids.map((id) => `(1, '${id}')`).join(", ")}`,
    );
    yield* run();
    for (const id of ids) {
      expect(objectsOf(id)).toEqual([]);
      expect(yield* tombstone(id)).toEqual([{ closed: true, generation: 0 }]);
    }
  });

const orphan = (id: string, seqNo: number) => store.put(chunk(id, seqNo));

const counted = () => {
  const count = { calls: 0 };
  const wrapped: Blobs = {
    ...bucket,
    list: (options) => {
      count.calls += 1;
      return bucket.list(options);
    },
    remove: (keys) => {
      count.calls += 1;
      return bucket.remove(keys);
    },
  };
  return { count, store: bucketReplayStore(wrapped) };
};

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    bucket.control.failing = false;
    yield* query("truncate projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(services, { excludeTestServices: true })("erasure re-sweep", (it) => {
  it.effect(
    "a PUT whose publish failed and is never retried is deleted once its erasure has landed",
    () =>
      Effect.gen(function* () {
        yield* eraseAndClose("s-a");
        yield* orphan("s-a", 2);
        yield* run();
        expect(objectsOf("s-a")).toHaveLength(1);
        expect(yield* swept()).toEqual([]);
        yield* land(["s-a"]);
        yield* run();
        expect(objectsOf("s-a")).toEqual([]);
        expect(yield* swept()).toEqual(["s-a"]);
        expect(yield* tombstone("s-a")).toEqual([
          { closed: true, generation: 0 },
        ]);
      }),
  );

  it.effect(
    "an abandoned first PUT that lands after the sweep closed the erasure is deleted",
    () =>
      Effect.gen(function* () {
        const late = chunk("s-b", 3);
        const gate = yield* Deferred.make<void>();
        const gated = bucketReplayStore({
          ...bucket,
          put: (key, value) =>
            Deferred.await(gate).pipe(Effect.andThen(bucket.put(key, value))),
        });
        const abandoned = yield* Effect.forkDetach(gated.put(late));
        yield* eraseAndClose("s-b");
        yield* Deferred.done(gate, Exit.void);
        yield* Fiber.join(abandoned);
        expect(objectsOf("s-b")).toEqual([chunkKey(late)]);
        yield* land(["s-b"]);
        yield* run();
        expect(objectsOf("s-b")).toEqual([]);
      }),
  );

  it.effect(
    "any number of failed runs loses nothing: the row stays unmarked until a success",
    () =>
      Effect.gen(function* () {
        yield* eraseAndClose("s-f");
        yield* orphan("s-f", 6);
        yield* land(["s-f"]);
        bucket.control.failing = true;
        for (let seqNo = 0; seqNo < 5; seqNo += 1) {
          yield* run();
        }
        bucket.control.failing = false;
        expect(yield* swept()).toEqual([]);
        expect(objectsOf("s-f")).toHaveLength(1);
        yield* query(
          "update replay_erasures set erased_at = erased_at - interval '3 days' where session_id = 's-f'",
        );
        yield* run();
        expect(objectsOf("s-f")).toEqual([]);
        expect(yield* swept()).toEqual(["s-f"]);
      }),
  );

  it.effect("a failure mid-run marks only the erasures it finished", () =>
    Effect.gen(function* () {
      const ids = ["s-m1", "s-m2", "s-m3"];
      yield* eraseAndClose(...ids);
      for (const [seqNo, id] of ids.entries()) {
        yield* orphan(id, 50 + seqNo);
      }
      yield* land(ids);
      const flaky = ReplayStore.of({
        ...store,
        deleteSessions: (sessions) =>
          sessions.some((session) => session.sessionId === "s-m2")
            ? Effect.fail(new ReplayStoreError({ cause: new Error("flaky") }))
            : store.deleteSessions(sessions),
      });
      yield* run().pipe(Effect.provideService(ReplayStore, flaky));
      expect(objectsOf("s-m1")).toEqual([]);
      expect(objectsOf("s-m2")).toHaveLength(1);
      expect(objectsOf("s-m3")).toHaveLength(1);
      expect(yield* swept()).toEqual(["s-m1"]);
      yield* run();
      for (const id of ids) {
        expect(objectsOf(id)).toEqual([]);
      }
      expect(yield* swept()).toEqual(ids);
    }),
  );

  it.effect("caps R2 calls per run and carries the rest to the next run", () =>
    Effect.gen(function* () {
      const ids = Array.from(
        { length: 12 },
        (_unused, seqNo) => `s-c${String(seqNo).padStart(2, "0")}`,
      );
      yield* eraseAndClose(...ids);
      for (const [seqNo, id] of ids.entries()) {
        yield* orphan(id, 60 + seqNo);
      }
      yield* land(ids);
      const cap = sessionR2Calls(MAX_DELETED_OBJECTS) + 9;
      const perRun: number[] = [];
      for (let runs = 0; runs < 20; runs += 1) {
        const { count, store: countedStore } = counted();
        const done = yield* resweepClosedErasures(
          countedStore,
          100,
          cap,
          ERASURE_LANDING_MS,
        );
        perRun.push(count.calls);
        if (done.caughtUp) {
          break;
        }
      }
      expect(perRun.length).toBeGreaterThan(2);
      for (const calls of perRun) {
        expect(calls).toBeLessThanOrEqual(cap);
      }
      for (const id of ids) {
        expect(objectsOf(id)).toEqual([]);
      }
      expect(yield* swept()).toEqual(ids);
    }),
  );

  it.effect(
    "a failing pending erasure does not stop the re-sweep of closed ones",
    () =>
      Effect.gen(function* () {
        yield* eraseAndClose("s-g");
        yield* orphan("s-g", 7);
        yield* land(["s-g"]);
        yield* query(
          "insert into replay_erasures (project_id, session_id) values (1, 's-stuck')",
        );
        const stuck = ReplayStore.of({
          ...store,
          deleteSessions: (sessions) =>
            sessions.some((session) => session.sessionId === "s-stuck")
              ? Effect.fail(new ReplayStoreError({ cause: new Error("stuck") }))
              : store.deleteSessions(sessions),
        });
        const done = yield* run().pipe(
          Effect.provideService(ReplayStore, stuck),
        );
        expect(done.erasedRecordings).toBe(0);
        expect(objectsOf("s-g")).toEqual([]);
        expect(yield* tombstone("s-stuck")).toEqual([
          { closed: false, generation: 0 },
        ]);
      }),
  );

  it.effect(
    "pages through erasures closed at the same instant, one per page",
    () =>
      Effect.gen(function* () {
        const ids = ["s-t1", "s-t2", "s-t3"];
        yield* eraseAndClose(...ids);
        expect(
          yield* query<{ closes: number }>(
            "select count(distinct erased_at)::int as closes from replay_erasures where session_id like 's-t%'",
          ),
        ).toEqual([{ closes: 1 }]);
        for (const [seqNo, id] of ids.entries()) {
          yield* orphan(id, 20 + seqNo);
        }
        yield* land(ids);
        yield* run({ recordingsPerBatch: 1 });
        for (const id of ids) {
          expect(objectsOf(id)).toEqual([]);
        }
        expect(yield* swept()).toEqual(ids);
      }),
  );

  it.effect(
    "leaves a session its object cap cut short unmarked and takes it again",
    () =>
      Effect.gen(function* () {
        const ids = ["s-k1", "s-k2"];
        yield* eraseAndClose(...ids);
        for (const [seqNo, id] of ids.entries()) {
          yield* orphan(id, 30 + seqNo);
          yield* orphan(id, 40 + seqNo);
        }
        yield* land(ids);
        const capped = bucketReplayStore(bucket, 1000, 1);
        const done = yield* resweepClosedErasures(
          capped,
          2,
          REPLAY_R2_CALLS,
          ERASURE_LANDING_MS,
        );
        expect(done).toEqual({ sessions: 2, objects: 4, caughtUp: true });
        for (const id of ids) {
          expect(objectsOf(id)).toEqual([]);
        }
      }),
  );

  it.effect("sweeps an erasure again after it reopens and closes again", () =>
    Effect.gen(function* () {
      yield* eraseAndClose("s-r");
      yield* land(["s-r"]);
      yield* run();
      expect(yield* swept()).toEqual(["s-r"]);
      const sql = yield* PgClient.PgClient;
      yield* queueReplayErasures(sql, [{ projectId: 1, sessionId: "s-r" }]);
      expect(yield* swept()).toEqual([]);
      yield* run();
      expect(yield* tombstone("s-r")).toEqual([
        { closed: true, generation: 1 },
      ]);
      yield* orphan("s-r", 8);
      yield* land(["s-r"]);
      yield* run();
      expect(objectsOf("s-r")).toEqual([]);
      expect(yield* swept()).toEqual(["s-r"]);
    }),
  );

  it.effect(
    "does not mark a close it did not sweep: a reopen and close in between stays unswept",
    () =>
      Effect.gen(function* () {
        yield* eraseAndClose("s-x");
        yield* orphan("s-x", 9);
        yield* land(["s-x"]);
        const sql = yield* PgClient.PgClient;
        const racing = ReplayStore.of({
          ...store,
          deleteSessions: (sessions) =>
            Effect.tap(store.deleteSessions(sessions), () =>
              sql.unsafe(
                "update replay_erasures set erased_at = now(), generation = generation + 1, resweep_done_at = null where session_id = 's-x'",
              ),
            ).pipe(Effect.orDie),
        });
        yield* resweepClosedErasures(
          racing,
          100,
          REPLAY_R2_CALLS,
          ERASURE_LANDING_MS,
        );
        expect(yield* swept()).toEqual([]);
        yield* orphan("s-x", 10);
        yield* land(["s-x"]);
        yield* run();
        expect(objectsOf("s-x")).toEqual([]);
        expect(yield* swept()).toEqual(["s-x"]);
      }),
  );

  it.effect("sweeps each close once and leaves live sessions alone", () =>
    Effect.gen(function* () {
      yield* eraseAndClose("s-c");
      yield* land(["s-c"]);
      yield* orphan("s-live", 4);
      yield* run();
      expect(yield* swept()).toEqual(["s-c"]);
      const { count, store: countedStore } = counted();
      const again = yield* resweepClosedErasures(
        countedStore,
        100,
        REPLAY_R2_CALLS,
        ERASURE_LANDING_MS,
      );
      expect(again).toEqual({ sessions: 0, objects: 0, caughtUp: true });
      expect(count.calls).toBe(0);
      expect(objectsOf("s-live")).toHaveLength(1);
      expect(yield* tombstone("s-c")).toEqual([
        { closed: true, generation: 0 },
      ]);
    }),
  );
});
