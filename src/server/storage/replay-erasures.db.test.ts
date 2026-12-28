import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { Recordings } from "../../recordings/recordings.ts";
import { deleteRecording } from "../api/recordings.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";
import {
  ERASURE_LANDING_MS,
  eraseReplays,
  queueReplayErasures,
} from "./replay-erasures.ts";
import {
  ReplayStore,
  ReplayStoreError,
  bucketReplayStore,
} from "./replay-store.ts";
import { RETENTION_LIMITS, enforceRetention } from "./retention.ts";
import { SymbolStore, bucketSymbolStore } from "./symbol-store.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
const faults = { failAfterPut: false };
const flakyReplays = ReplayStore.of({
  ...replays,
  put: (chunk) =>
    Effect.flatMap(replays.put(chunk), () =>
      faults.failAfterPut
        ? Effect.fail(new ReplayStoreError({ cause: "connection lost" }))
        : Effect.void,
    ),
});
const replayLayer = Layer.succeed(ReplayStore, flakyReplays);
const services = Layer.mergeAll(
  ProjectedStream.pipe(
    Layer.provide(WebCryptoLayer),
    Layer.provide(Layer.merge(adminLayer, replayLayer)),
  ),
  replayLayer,
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
  adminLayer,
);

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, { replay: true }));

const retain = (limits = RETENTION_LIMITS) =>
  enforceRetention(new Date(), limits);

let counter = 0;
const snapshot = (
  sessionId: string,
  times: readonly number[],
  distinctId = "user-1",
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: "$snapshot",
    distinctId,
    properties: {
      $session_id: sessionId,
      $window_id: "w1",
      $snapshot_data: times.map((timestamp) => ({ type: 3, timestamp })),
    },
    timestamp: "2026-12-07T12:00:00Z",
    receivedAt: "2026-12-07T12:00:01Z",
  };
};

const objectsOf = (sessionId: string) =>
  [...bucket.objects.keys()].filter((key) =>
    key.startsWith(`p/1/s/${sessionId}/`),
  );

const deleteDuringPut = (sessionId: string) => {
  bucket.control.beforePut = () => {
    bucket.control.beforePut = undefined;
    return Effect.runPromise(
      deleteRecording(1, sessionId).pipe(
        Effect.provide(Layer.merge(adminLayer, replayLayer)),
      ),
    );
  };
};

const resweptIds = () =>
  Effect.map(
    query<{ id: string }>(
      "select session_id as id from replay_erasures where resweep_done_at is not null order by session_id",
    ),
    (rows) => rows.map((row) => row.id),
  );

const pending = () =>
  query<{ id: string }>(
    "select session_id as id from replay_erasures where erased_at is null",
  );

const lateWriteThatFails = (sessionId: string) =>
  Effect.gen(function* lateWrite() {
    yield* write([snapshot(sessionId, [1000, 2000])]);
    deleteDuringPut(sessionId);
    faults.failAfterPut = true;
    const late = snapshot(sessionId, [500]);
    const failed = yield* Effect.exit(write([late]));
    faults.failAfterPut = false;
    expect(Exit.isFailure(failed)).toBe(true);
    expect(objectsOf(sessionId)).toHaveLength(1);
    return late;
  });

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    bucket.control.beforePut = undefined;
    faults.failAfterPut = false;
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, replay_erasures, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days, settings) values ('phc_test', 'test', 36500, jsonb_build_object('session_recording_opt_in', true))",
    );
  }).pipe(Effect.provide(services)),
);

layer(services, { excludeTestServices: true })("replay erasure", (it) => {
  it.effect(
    "a lost PUT reply's unindexed object is deleted by the re-sweep once its erasure has landed",
    () =>
      Effect.gen(function* () {
        yield* lateWriteThatFails("late");
        yield* retain();
        expect(yield* pending()).toEqual([]);
        expect(
          yield* query("select session_id from session_recordings"),
        ).toEqual([]);
        expect(objectsOf("late")).toHaveLength(1);
        yield* query(
          `update replay_erasures set erased_at = erased_at - make_interval(secs => ${ERASURE_LANDING_MS / 1000 + 1})`,
        );
        yield* retain();
        expect(objectsOf("late")).toEqual([]);
        expect(yield* resweptIds()).toEqual(["late"]);
      }),
  );
  it.effect(
    "a late block reopening a re-swept erasure clears its mark in the same statement",
    () =>
      Effect.gen(function* () {
        const late = yield* lateWriteThatFails("late");
        yield* retain();
        yield* query(
          `update replay_erasures set erased_at = erased_at - make_interval(secs => ${ERASURE_LANDING_MS / 1000 + 1})`,
        );
        yield* retain();
        expect(yield* resweptIds()).toEqual(["late"]);
        yield* write([late]);
        expect(yield* pending()).toEqual([{ id: "late" }]);
        expect(yield* resweptIds()).toEqual([]);
      }),
  );
  it.effect(
    "every fold statement that reopens an erasure also clears its re-sweep mark",
    () =>
      Effect.gen(function* () {
        const [fold] = yield* query<{ body: string }>(
          String.raw`select string_agg(prosrc, E'\n') as body from pg_proc where proname like 'openhawk_fold%'`,
        );
        const reopens = (fold?.body ?? "")
          .split(";")
          .filter((statement) => /erased_at\s*=\s*NULL/iu.test(statement));
        expect(reopens.length).toBeGreaterThanOrEqual(3);
        for (const statement of reopens) {
          expect(statement).toMatch(/resweep_done_at\s*=\s*NULL/iu);
        }
      }),
  );
  it.effect(
    "a retry reopens cleanup without recreating the deleted recording",
    () =>
      Effect.gen(function* () {
        const late = yield* lateWriteThatFails("late");
        yield* write([late]);
        expect(yield* pending()).toEqual([{ id: "late" }]);
        expect(
          yield* query("select session_id from session_recordings"),
        ).toEqual([]);
        yield* retain();
        expect(yield* pending()).toEqual([]);
        expect(objectsOf("late")).toEqual([]);
      }),
  );
  it.effect(
    "an older listing cannot finish cleanup reopened by a later publication",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const sessions = [{ projectId: 1, sessionId: "stalled" }];
        const first = yield* queueReplayErasures(sql, sessions);
        const second = yield* queueReplayErasures(sql, sessions);
        expect((yield* eraseReplays(flakyReplays, first)).erased).toBe(0);
        expect(yield* pending()).toEqual([{ id: "stalled" }]);
        expect((yield* eraseReplays(flakyReplays, second)).erased).toBe(1);
      }),
  );
  it.effect(
    "drains late recording metadata and a separate session across one-row pages",
    () =>
      Effect.gen(function* () {
        yield* write([snapshot("late", [1000])]);
        deleteDuringPut("late");
        yield* write([snapshot("late", [2000])]);
        expect(yield* pending()).toEqual([{ id: "late" }]);
        yield* query(
          "insert into replay_erasures(project_id,session_id) values(1,'other')",
        );
        expect(
          (yield* retain({ ...RETENTION_LIMITS, recordingsPerBatch: 1 }))
            .erasedRecordings,
        ).toBe(2);
        expect(yield* pending()).toEqual([]);
        expect(objectsOf("late")).toEqual([]);
      }),
  );

  it.effect("finishes a delete at once when no write is in flight", () =>
    Effect.gen(function* test() {
      yield* write([snapshot("done", [1000, 2000])]);
      yield* Effect.provide(deleteRecording(1, "done"), replayLayer);
      expect(yield* pending()).toEqual([]);
      expect(objectsOf("done")).toEqual([]);
    }),
  );

  it.effect(
    "a fenced id's late block drops only that block from another person's session",
    () =>
      Effect.gen(function* test() {
        yield* write([snapshot("shared", [1000], "owner")]);
        yield* write([snapshot("theirs", [1000], "gone")]);
        yield* query(
          "insert into basin_erasure (project_id, distinct_id, recordings_through) values (1, 'gone', '2100-01-01T00:00:00Z')",
        );
        yield* write([
          snapshot("shared", [2000], "gone"),
          snapshot("theirs", [2000], "gone"),
          snapshot("fresh", [2000], "gone"),
        ]);
        expect(
          yield* query(
            "select session_id, distinct_id from session_recordings order by session_id",
          ),
        ).toEqual([{ session_id: "shared", distinct_id: "owner" }]);
        expect(
          yield* query(
            "select count(*)::int as count from session_recording_blocks where session_id = 'shared'",
          ),
        ).toEqual([{ count: 1 }]);
        expect(
          yield* query(
            "select session_id from replay_erasures order by session_id",
          ),
        ).toEqual([{ session_id: "fresh" }, { session_id: "theirs" }]);
      }),
  );

  it.effect("a reopened erasure is drained after those queued before it", () =>
    Effect.gen(function* test() {
      const sql = yield* PgClient.PgClient;
      yield* query(
        "insert into replay_erasures (project_id, session_id, queued_at) values (1, 'a', now() - interval '2 hours'), (1, 'b', now() - interval '1 hour')",
      );
      yield* queueReplayErasures(sql, [{ projectId: 1, sessionId: "a" }]);
      const page = yield* (yield* Recordings).pendingErasures({
        limit: 10,
        after: undefined,
        skipProjects: [],
      });
      expect(page.map((row) => row.sessionId)).toEqual(["b", "a"]);
    }),
  );

  it.effect(
    "erases a recording with more objects than one batch deletes in one run",
    () =>
      Effect.gen(function* test() {
        yield* write([snapshot("long", [1000])]);
        yield* write([snapshot("long", [2000])]);
        yield* query(
          "insert into replay_erasures (project_id, session_id) values (1, 'long')",
        );
        const summary = yield* retain().pipe(
          Effect.provideService(
            ReplayStore,
            bucketReplayStore(bucket, 1000, 1),
          ),
        );
        expect(summary.erasedRecordings).toBe(1);
        expect(objectsOf("long")).toEqual([]);
      }),
  );

  it.effect(
    "one project's backlog cannot take another project's share of a run",
    () =>
      Effect.gen(function* test() {
        yield* query(
          "insert into projects (token, name, replay_retention_days, settings) values ('phc_other', 'other', 36500, jsonb_build_object('session_recording_opt_in', true))",
        );
        yield* query(
          "insert into replay_erasures (project_id, session_id, queued_at) select 1, 'busy-' || i, now() - interval '1 day' + i * interval '1 second' from generate_series(1, 5) i",
        );
        yield* query(
          "insert into replay_erasures (project_id, session_id) values (2, 'quiet')",
        );
        const summary = yield* retain({
          ...RETENTION_LIMITS,
          recordingsPerBatch: 2,
          replayR2Calls: 4,
        });
        expect(summary.erasedRecordings).toBe(3);
        expect(
          yield* query(
            "select project_id::int as project, count(*)::int as count from replay_erasures where erased_at is null group by project_id order by project_id",
          ),
        ).toEqual([{ project: 1, count: 3 }]);
      }),
  );
});
