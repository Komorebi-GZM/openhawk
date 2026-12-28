import { Cache, Effect, Exit, Scheduler } from "effect";

import type { TokenRow } from "../../projects/projects.ts";
import { PipelineError } from "./event-sink.ts";
import type { TokenCacheLimits } from "./token-authority.ts";

const bytes = new TextEncoder();

const fitsIn = (limits: TokenCacheLimits) => (row: TokenRow) =>
  bytes.encode(JSON.stringify(row)).length <= limits.rowBytes;

export const unpaused = Effect.provideService(
  Scheduler.PreventSchedulerYield,
  true,
);

type Pending = { count: number; decidedAt: number };
export type Ticket = { readonly pending: Pending; readonly seq: number };

const decided = ({ pending, seq }: Ticket) => pending.decidedAt === seq;

export const makeLedger = (limits: TokenCacheLimits) =>
  Effect.gen(function* () {
    const lastGood = yield* Cache.makeWith(
      (): Effect.Effect<TokenRow, PipelineError> =>
        Effect.fail(
          new PipelineError({ status: 503, stage: "lookup", reason: "error" }),
        ),
      {
        capacity: limits.capacity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? limits.staleMs : 0),
      },
    );
    const inFlight = new Map<string, Pending>();
    const counter = { seq: 0 };
    const fits = fitsIn(limits);
    const watching = <Value, Failure, Requires>(
      digest: string,
      use: (ticket: Ticket) => Effect.Effect<Value, Failure, Requires>,
    ) =>
      Effect.acquireUseRelease(
        Effect.sync((): Ticket => {
          const pending = inFlight.get(digest) ?? { count: 0, decidedAt: 0 };
          pending.count++;
          inFlight.set(digest, pending);
          return { pending, seq: ++counter.seq };
        }),
        use,
        ({ pending }) =>
          Effect.sync(() => {
            pending.count--;
            if (pending.count === 0) {
              inFlight.delete(digest);
            }
          }),
      );
    const revoke = (digest: string) =>
      Effect.suspend(() => {
        const pending = inFlight.get(digest);
        if (pending !== undefined) {
          pending.decidedAt = ++counter.seq;
        }
        return Cache.invalidate(lastGood, digest);
      }).pipe(unpaused);
    const revokeAll = Effect.suspend(() => {
      const at = ++counter.seq;
      for (const pending of inFlight.values()) {
        pending.decidedAt = at;
      }
      return Cache.invalidateAll(lastGood);
    }).pipe(unpaused);
    const remember = (
      digest: string,
      { pending, seq }: Ticket,
      row: TokenRow | null,
    ) =>
      Effect.suspend(() => {
        if (seq < pending.decidedAt) {
          return Effect.void;
        }
        pending.decidedAt = seq;
        return row !== null && fits(row)
          ? Cache.set(lastGood, digest, row)
          : Cache.invalidate(lastGood, digest);
      }).pipe(unpaused);
    const known = (digest: string) => Cache.getOption(lastGood, digest);
    return {
      fits,
      known,
      watching,
      decided,
      revoke,
      revokeAll,
      remember,
    };
  });
export type Ledger = Effect.Success<ReturnType<typeof makeLedger>>;
