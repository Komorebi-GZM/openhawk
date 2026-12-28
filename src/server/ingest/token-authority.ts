import { Cache, Clock, Context, Effect, Exit, Layer, Option } from "effect";
import { ConnectionError, SqlError } from "effect/sql/SqlError";

import type { DatabaseLayer } from "../../db/database.ts";
import type { QueryFailure } from "../../db/failure.ts";
import { isTransientConnection, refusalOf } from "../../db/outage.ts";
import { Projects } from "../../projects/projects.ts";
import type { RecordingRow, TokenRow } from "../../projects/projects.ts";
import { clockAtLeast } from "../lib/time.ts";
import { ErasureAnswers } from "./erasure-answers.ts";
import type { PipelineError } from "./event-sink.ts";
import {
  budgetMs,
  isLookupTimeout,
  timedAuthority,
  unavailable,
} from "./lookup-budget.ts";
import type { Ledger, Ticket } from "./token-ledger.ts";
import { makeLedger, unpaused } from "./token-ledger.ts";

export interface TokenCacheLimits {
  readonly capacity: number;
  readonly foundMs: number;
  readonly unknownMs: number;
  readonly staleMs: number;
  readonly rowBytes: number;
}

export const TOKEN_CACHE_LIMITS: TokenCacheLimits = {
  capacity: 128,
  foundMs: 30_000,
  unknownMs: 5000,
  staleMs: 86_400_000,
  rowBytes: 16_384,
};

const fromProjects = <Value>(
  database: DatabaseLayer,
  read: (projects: Projects["Service"]) => Effect.Effect<Value, QueryFailure>,
) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(database), (services) =>
      read(Context.get(services, Projects)),
    ),
  );

const withoutErased = (found: RecordingRow): TokenRow => ({
  id: found.id,
  digest: found.digest,
  anonymizeIps: found.anonymizeIps,
  settings: found.settings,
});

const checked = <Row extends TokenRow>(
  digest: string,
  rows: readonly Row[],
): Effect.Effect<Row | null, PipelineError> => {
  const [row] = rows;
  if (
    rows.length > 1 ||
    (row !== undefined &&
      (row.digest !== digest || !Number.isSafeInteger(row.id) || row.id <= 0))
  ) {
    return Effect.fail(unavailable());
  }
  return Effect.succeed(row ?? null);
};

type Looked = { readonly row: TokenRow | null; readonly elapsedMs: number };

const timed = <Value, Failure, Requires>(
  read: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const value = yield* timedAuthority(read);
    return { value, elapsedMs: (yield* Clock.currentTimeMillis) - started };
  });

const tokenCache = (limits: TokenCacheLimits, ledger: Ledger) =>
  Cache.makeWith(
    (): Effect.Effect<Looked, PipelineError> => Effect.fail(unavailable()),
    {
      capacity: limits.capacity,
      timeToLive: (exit) => {
        if (Exit.isFailure(exit)) {
          return 0;
        }
        const { row, elapsedMs } = exit.value;
        if (row === null) {
          return Math.max(0, limits.unknownMs - elapsedMs);
        }
        return ledger.fits(row) ? Math.max(0, limits.foundMs - elapsedMs) : 0;
      },
    },
  );

type Stamp = { mono: number; wall: number };
const stamp = Effect.clockWith((clock) =>
  Effect.succeed<Stamp>({
    mono: Number(clock.currentTimeNanosUnsafe()) / 1_000_000,
    wall: clock.currentTimeMillisUnsafe(),
  }),
);
const WARNING_PAUSE_MS = 60_000;
const DIGEST = /^[a-f0-9]{64}$/u;

type Recording = {
  readonly row: TokenRow | null;
  readonly erased: ReadonlySet<string>;
};

export class TokenCache extends Context.Service<
  TokenCache,
  {
    readonly read: (
      database: DatabaseLayer,
      digest: string,
    ) => Effect.Effect<TokenRow | null, PipelineError | QueryFailure>;
    readonly readRecording: (
      database: DatabaseLayer,
      digest: string,
      sessions: readonly string[],
    ) => Effect.Effect<Recording, PipelineError | QueryFailure>;
    readonly lastKnown: (
      digest: string,
    ) => Effect.Effect<Option.Option<TokenRow>>;
    readonly warnRefused: (reason: string) => Effect.Effect<void>;
    readonly forget: (digest: string) => Effect.Effect<void>;
    readonly clear: Effect.Effect<void>;
  }
>()("openhawk/ingest/TokenCache") {}

export const makeTokenCache = (limits: TokenCacheLimits) =>
  Effect.gen(function* () {
    const ledger = yield* makeLedger(limits);
    const tokens = yield* tokenCache(limits, ledger);
    const state: {
      last: Stamp | undefined;
      epoch: number;
      warnAgainAt: number;
    } = { last: undefined, epoch: 0, warnAgainAt: 0 };
    const erasures = new ErasureAnswers(() => state.last);
    const atLatest = clockAtLeast(() => state.last?.wall ?? 0);
    const remembered = (digest: string, ticket: Ticket, row: TokenRow | null) =>
      Effect.gen(function* () {
        yield* ledger.remember(digest, ticket, row);
        if (row === null && ledger.decided(ticket)) {
          yield* Cache.invalidate(tokens, digest);
        }
      }).pipe(unpaused);
    const cache = (digest: string, ticket: Ticket, looked: Looked) =>
      Effect.suspend(() =>
        ledger.decided(ticket)
          ? Cache.set(tokens, digest, looked)
          : Effect.void,
      ).pipe(unpaused);
    const clear = Effect.gen(function* () {
      state.epoch++;
      yield* ledger.revokeAll;
      yield* Cache.invalidateAll(tokens);
      erasures.clear();
    }).pipe(unpaused);
    const sample = (now: Stamp, start?: Stamp) =>
      Effect.gen(function* () {
        if (
          !Number.isFinite(now.mono) ||
          !Number.isFinite(now.wall) ||
          (start !== undefined &&
            (now.mono < start.mono || now.wall < start.wall))
        ) {
          yield* clear;
          state.last = undefined;
          return null;
        }
        state.last = {
          mono: Math.max(state.last?.mono ?? now.mono, now.mono),
          wall: Math.max(state.last?.wall ?? now.wall, now.wall),
        };
        return { local: now, high: state.last };
      });
    const steady = Effect.gen(function* () {
      const now = yield* stamp;
      const sampled = yield* sample(now);
      if (
        sampled === null ||
        now.mono < sampled.high.mono - budgetMs ||
        now.wall < sampled.high.wall - budgetMs
      ) {
        yield* clear;
        state.last = undefined;
        yield* sample(now);
      }
    });
    const observed = Effect.flatMap(stamp, (now) => sample(now));
    const read = (database: DatabaseLayer, digest: string) =>
      Effect.gen(function* () {
        if (!DIGEST.test(digest)) {
          return yield* unavailable();
        }
        yield* steady;
        const cached = yield* atLatest(Cache.getOption(tokens, digest));
        if (Option.isSome(cached)) {
          return structuredClone(cached.value.row);
        }
        return yield* ledger.watching(digest, (ticket) =>
          Effect.gen(function* () {
            const { value: row, elapsedMs } = yield* timed(
              fromProjects(database, (projects) =>
                projects.byToken(digest),
              ).pipe(
                Effect.flatMap((rows) => checked(digest, rows)),
                Effect.tap((answer) => remembered(digest, ticket, answer)),
              ),
            );
            yield* cache(digest, ticket, { row, elapsedMs });
            return structuredClone(row);
          }),
        );
      }).pipe(Effect.ensuring(observed));
    const readRecording = (
      database: DatabaseLayer,
      digest: string,
      sessions: readonly string[],
    ) =>
      Effect.gen(function* recording() {
        yield* steady;
        const sampled = yield* sample(yield* stamp);
        if (!sampled || !DIGEST.test(digest)) {
          return yield* unavailable();
        }
        const { local: start, high } = sampled;
        const generation = state.epoch;
        const prior = yield* atLatest(Cache.getOption(tokens, digest));
        if (Option.isNone(prior)) {
          return yield* ledger.watching(digest, (ticket) =>
            Effect.gen(function* () {
              const { value: found, elapsedMs } = yield* timed(
                Effect.flatMap(
                  fromProjects(database, (projects) =>
                    projects.forRecording(digest, sessions),
                  ),
                  (rows) => checked(digest, rows),
                ).pipe(
                  Effect.tap((answer) =>
                    answer === null
                      ? remembered(digest, ticket, null)
                      : Effect.void,
                  ),
                ),
              );
              const finish = yield* sample(yield* stamp, start);
              if (
                !finish ||
                generation !== state.epoch ||
                found?.erased.some((id) => !sessions.includes(id)) === true
              ) {
                return yield* unavailable();
              }
              const row = found === null ? null : withoutErased(found);
              yield* remembered(digest, ticket, row);
              yield* cache(digest, ticket, { row, elapsedMs });
              if (found === null || row === null) {
                return { row: null, erased: new Set<string>() };
              }
              const { erased } = found;
              return erasures.withErased(
                row,
                sessions,
                erasures.note(
                  row.id,
                  sessions,
                  new Set(erased),
                  start,
                  finish.high,
                ),
              );
            }),
          );
        }
        const row = structuredClone(prior.value.row);
        if (row === null) {
          return { row, erased: new Set<string>() };
        }
        const { erased, missing } = erasures.known(row.id, sessions, high);
        if (missing.length === 0) {
          return { row, erased };
        }
        const answered = yield* timedAuthority(
          fromProjects(database, (projects) =>
            projects.erasedSessions(row.id, missing),
          ),
        );
        const finish = yield* sample(yield* stamp, start);
        if (
          answered.some((id) => !missing.includes(id)) ||
          !finish ||
          generation !== state.epoch ||
          finish.local.mono >= start.mono + budgetMs ||
          finish.local.wall >= start.wall + budgetMs
        ) {
          return yield* unavailable();
        }
        const found = new Set(answered);
        erasures.note(row.id, missing, found, start, finish.high);
        for (const session of found) {
          erased.add(session);
        }
        return erasures.withErased(row, sessions, erased);
      }).pipe(Effect.ensuring(observed));
    const lastKnown = (digest: string) =>
      Effect.gen(function* () {
        yield* steady;
        return yield* atLatest(ledger.known(digest));
      }).pipe(
        Effect.map((row) => Option.map(row, (known) => structuredClone(known))),
        Effect.catch(() => Effect.succeed(Option.none<TokenRow>())),
      );
    const warnRefused = (reason: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        if (now < state.warnAgainAt) {
          return Effect.void;
        }
        state.warnAgainAt = now + WARNING_PAUSE_MS;
        return Effect.logWarning(
          "the database refuses project lookups, using remembered projects",
          { reason },
        );
      });
    const forget = (digest: string) =>
      Effect.andThen(
        Cache.invalidate(tokens, digest),
        ledger.revoke(digest),
      ).pipe(unpaused);
    return TokenCache.of({
      read,
      readRecording,
      lastKnown,
      warnRefused,
      forget,
      clear,
    });
  });

const unreachable = (error: unknown) =>
  isTransientConnection(error) ||
  refusalOf(error) !== null ||
  (error instanceof SqlError && error.reason instanceof ConnectionError) ||
  isLookupTimeout(error);

export const lastKnownWhenUnreachable =
  (digest: string) =>
  <Failure>(error: Failure) =>
    Effect.gen(function* () {
      if (!unreachable(error)) {
        return yield* Effect.fail(error);
      }
      const tokens = yield* TokenCache;
      const known = yield* tokens.lastKnown(digest);
      if (Option.isNone(known)) {
        return yield* Effect.fail(error);
      }
      const refusal = refusalOf(error);
      if (refusal !== null) {
        yield* tokens.warnRefused(refusal);
      }
      return known.value;
    });
