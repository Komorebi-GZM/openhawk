import {
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Ref,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { runLakeQuery } from "../../cloud/lake/lake-sql.ts";
import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import {
  MAX_STREAM_SEND_BYTES,
  streamRowBytes,
} from "../storage/stream-record.ts";
import {
  BACKOFF_RETRIES,
  backoff,
  provisionLake,
  retriedStatus,
} from "./live-cloudflare.ts";

export { liveCredentials } from "./live-cloudflare.ts";

const QUERY_PARALLEL = 16;
const QUERY_SPACING_MS = 50;
const SEND_PARALLEL = 8;
const QUIET = Duration.seconds(2);
const POLL = Duration.seconds(5);
const VISIBLE_WITHIN = Duration.minutes(10);
const BILLED_MINIMUM_BYTES = 10 * 1024 * 1024;
const TABLE_NOT_FOUND = 40_010;
const RATE_LIMITED = 80_014;

class LakeNotVisible extends Data.TaggedError("LakeNotVisible")<{
  readonly expected: Readonly<Record<string, number>>;
  readonly seen: Readonly<Record<string, number>>;
}> {}

const LakeFailure = Schema.Struct({
  status: Schema.Finite,
  codes: Schema.optional(Schema.Array(Schema.Finite)),
});
const lakeFailure = Schema.decodeUnknownOption(LakeFailure);

const failedWith = (
  error: unknown,
  matches: (status: number, codes: readonly number[]) => boolean,
) =>
  Option.exists(lakeFailure(error), ({ status, codes }) =>
    matches(status, codes ?? []),
  );

const rateLimited = (error: unknown) =>
  failedWith(
    error,
    (status, codes) => retriedStatus(status) || codes.includes(RATE_LIMITED),
  );

interface Tally {
  readonly queries: number;
  readonly retried: number;
  readonly bytesScanned: number;
  readonly billedBytes: number;
}

interface Pending {
  readonly deferred: Deferred.Deferred<number, unknown>;
  readonly projects: ReadonlyMap<number, number>;
  readonly rows: readonly StreamRecord[];
}

interface SeedState {
  readonly next: number;
  readonly sets: ReadonlyMap<string, Deferred.Deferred<number, unknown>>;
  readonly pending: readonly Pending[];
  readonly flushing: boolean;
  readonly lastAdded: number;
}

const batches = (rows: readonly StreamRecord[]) => {
  const result: StreamRecord[][] = [];
  let batch: StreamRecord[] = [];
  let bytes = 2;
  for (const row of rows) {
    const size = streamRowBytes(row) + 1;
    if (batch.length > 0 && bytes + size > MAX_STREAM_SEND_BYTES) {
      result.push(batch);
      batch = [];
      bytes = 2;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length > 0) {
    result.push(batch);
  }
  return result;
};

const fresh = (
  state: SeedState,
  standIn: number,
  records: readonly StreamRecord[],
) => {
  const projects = new Map<number, number>();
  let { next } = state;
  for (const row of records) {
    if (!projects.has(row.project_id)) {
      projects.set(row.project_id, next);
      next += 1;
    }
  }
  if (projects.size === 0) {
    projects.set(standIn, next);
    next += 1;
  }
  const rows = records.map((row) => ({
    ...row,
    project_id: projects.get(row.project_id) ?? 0,
  }));
  return { next, projects, rows };
};

const makeLiveLake = Effect.gen(function* liveLake() {
  const { bucket, lake, send, client } = yield* provisionLake;
  const permits = yield* Semaphore.make(QUERY_PARALLEL);
  const pacer = yield* Semaphore.make(1);
  const tally = yield* Ref.make<Tally>({
    queries: 0,
    retried: 0,
    bytesScanned: 0,
    billedBytes: 0,
  });
  yield* Effect.addFinalizer(() =>
    Effect.flatMap(Ref.get(tally), (totals) =>
      Effect.logInfo(`live lake ${bucket} queries`, totals),
    ),
  );

  const paced = pacer.withPermit(
    Effect.sleep(Duration.millis(QUERY_SPACING_MS)),
  );

  const counted = (scanned: number | undefined) =>
    Ref.update(tally, (totals) => ({
      ...totals,
      queries: totals.queries + 1,
      bytesScanned: totals.bytesScanned + (scanned ?? 0),
      billedBytes:
        totals.billedBytes + Math.max(scanned ?? 0, BILLED_MINIMUM_BYTES),
    }));

  const query = (sql: string) =>
    permits
      .withPermit(
        Effect.andThen(
          paced,
          runLakeQuery(lake, sql).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.tap(({ scan }) => counted(scan.bytesScanned)),
            Effect.tapError((error) =>
              rateLimited(error)
                ? Ref.update(tally, (totals) => ({
                    ...totals,
                    retried: totals.retried + 1,
                  }))
                : Effect.void,
            ),
          ),
        ),
      )
      .pipe(
        Effect.retry({
          while: rateLimited,
          schedule: backoff,
          times: BACKOFF_RETRIES,
        }),
      );

  const counts = (low: number, high: number) =>
    query(
      `SELECT project_id, count(*) AS n FROM ${LAKE_EVENTS} WHERE project_id BETWEEN ${low} AND ${high} GROUP BY project_id`,
    ).pipe(
      Effect.map(({ rows }): Readonly<Record<string, number>> =>
        Object.fromEntries(
          rows.map((row) => [String(row["project_id"]), Number(row["n"])]),
        ),
      ),
      Effect.catchIf(
        (error) =>
          failedWith(error, (_status, codes) =>
            codes.includes(TABLE_NOT_FOUND),
          ),
        () => Effect.succeed<Readonly<Record<string, number>>>({}),
      ),
    );

  const visible = (expected: Readonly<Record<string, number>>) =>
    Effect.gen(function* waitVisible() {
      const ids = Object.keys(expected).map(Number);
      const seen = yield* Ref.make<Readonly<Record<string, number>>>({});
      yield* counts(Math.min(...ids), Math.max(...ids)).pipe(
        Effect.tap((found) => Ref.set(seen, found)),
        Effect.repeat({
          until: (found) =>
            Object.entries(expected).every(
              ([project, rows]) => found[project] === rows,
            ),
          schedule: Schedule.spaced(POLL),
        }),
        Effect.timeoutOrElse({
          duration: VISIBLE_WITHIN,
          orElse: () =>
            Effect.flatMap(
              Ref.get(seen),
              (last) => new LakeNotVisible({ expected, seen: last }),
            ),
        }),
      );
    });

  const seed = (standIn: number, batch: readonly Pending[]) =>
    Effect.gen(function* seedBatch() {
      const rows = batch.flatMap((pending) => pending.rows);
      const expected: Record<string, number> = {};
      for (const row of rows) {
        expected[String(row.project_id)] =
          (expected[String(row.project_id)] ?? 0) + 1;
      }
      const started = yield* Clock.currentTimeMillis;
      yield* Effect.forEach(batches(rows), send, {
        concurrency: SEND_PARALLEL,
        discard: true,
      });
      const sent = yield* Clock.currentTimeMillis;
      if (rows.length > 0) {
        yield* visible(expected);
      }
      const shown = yield* Clock.currentTimeMillis;
      yield* Effect.logInfo(
        `live lake ${bucket} seeded ${rows.length} rows in ${batch.length} record sets`,
        { sendMs: sent - started, visibleMs: shown - sent },
      );
      yield* Effect.forEach(
        batch,
        ({ deferred, projects }) =>
          Deferred.succeed(deferred, projects.get(standIn) ?? 0),
        { discard: true },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.forEach(
          batch,
          ({ deferred }) => Deferred.failCause(deferred, cause),
          { discard: true },
        ),
      ),
    );

  const scope = yield* Effect.scope;
  const seeds = yield* Ref.make<SeedState>({
    next: 1,
    sets: new Map(),
    pending: [],
    flushing: false,
    lastAdded: 0,
  });

  const flush = (standIn: number) =>
    Effect.gen(function* flushWhenQuiet() {
      for (;;) {
        yield* Effect.sleep(QUIET);
        const now = yield* Clock.currentTimeMillis;
        const quiet = yield* Ref.modify(seeds, (state) =>
          now - state.lastAdded < Duration.toMillis(QUIET)
            ? [{ ready: false, batch: [] }, state]
            : [
                { ready: true, batch: state.pending },
                { ...state, pending: [], flushing: false },
              ],
        );
        if (quiet.ready) {
          return yield* seed(standIn, quiet.batch);
        }
      }
    });

  const projectFor = (standIn: number, records: readonly StreamRecord[]) =>
    Effect.gen(function* project() {
      const key = JSON.stringify(records);
      const made = yield* Deferred.make<number, unknown>();
      const now = yield* Clock.currentTimeMillis;
      const { deferred, startFlush } = yield* Ref.modify(seeds, (state) => {
        const known = state.sets.get(key);
        if (known !== undefined) {
          return [{ deferred: known, startFlush: false }, state];
        }
        const { next, projects, rows } = fresh(state, standIn, records);
        return [
          { deferred: made, startFlush: !state.flushing },
          {
            next,
            sets: new Map([...state.sets, [key, made]]),
            pending: [...state.pending, { deferred: made, projects, rows }],
            flushing: true,
            lastAdded: now,
          },
        ];
      });
      if (startFlush) {
        yield* Effect.forkIn(flush(standIn), scope);
      }
      return yield* Deferred.await(deferred);
    });

  return { query, projectFor } as const;
});

export class LiveLake extends Context.Service<
  LiveLake,
  Effect.Success<typeof makeLiveLake>
>()("openhawk/testing/LiveLake") {}

export const liveLake = ManagedRuntime.make(
  Layer.effect(LiveLake, makeLiveLake).pipe(
    Layer.provide(FetchHttpClient.layer),
  ),
);
