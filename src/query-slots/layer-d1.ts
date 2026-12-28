import { sql } from "drizzle-orm";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { isSqlError, StatementTimeoutError } from "effect/sql/SqlError";

import { D1, fromNow, within } from "../db/d1.ts";
import { now } from "../db/tables/sqlite/time.ts";
import { retryThroughFailover } from "../server/ingest/failover-retry.ts";
import { WebCryptoLayer } from "../server/lib/crypto.ts";
import {
  LAKE_SLOTS,
  LEASE_MS,
  QuerySlots,
  SLOT_POOLS,
  SlotsBusy,
} from "./query-slots.ts";
import type { Lane, SlotPool } from "./query-slots.ts";

const HELD_MS = 65_000;
const POOL_LEASE_MS = 75_000;
const LONGEST_STATEMENT_MS = 30_000;

const mayStillRun = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  Option.exists(
    Cause.findErrorOption(exit.cause),
    (error) =>
      isSqlError(error) && error.reason instanceof StatementTimeoutError,
  );

const decodeUse = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({ project: Schema.Finite, mine: Schema.Finite }),
  ]),
);

export const QuerySlotsD1 = Layer.effect(
  QuerySlots,
  Effect.gen(function* () {
    const { batch } = yield* D1;
    const random = yield* SecureRandom.SecureRandom;
    const claim = (
      lane: Lane | SlotPool,
      projectId: number,
      holder: string,
      limits: {
        readonly perProject: number;
        readonly total: number | null;
        readonly leaseMs: number;
      },
    ) =>
      Effect.gen(function* () {
        const { perProject, total, leaseMs } = limits;
        const slots = JSON.stringify(
          Array.from({ length: perProject }, (_unused, slot) => slot),
        );
        const [, used] = yield* batch([
          sql`insert into query_slots (project_id, lane, slot, holder, expires_at)
            select ${projectId}, ${lane}, free.value, ${holder}, ${fromNow(leaseMs)}
            from json_each(${slots}) free
            where not exists (
                select 1 from query_slots held
                where held.project_id = ${projectId} and held.lane = ${lane}
                  and (held.slot = free.value or held.holder = ${holder})
                  and held.expires_at > ${now}
              )
              and (${total} is null or
                (select count(*) from query_slots
                  where lane = ${lane} and expires_at > ${now}) < ${total})
            order by free.value limit 1
            on conflict (project_id, lane, slot) do update
              set holder = excluded.holder, expires_at = excluded.expires_at`,
          sql`select count(*) as project,
              count(*) filter (where holder = ${holder}) as mine
            from query_slots
            where project_id = ${projectId} and lane = ${lane}
              and expires_at > ${now}`,
        ]).pipe(retryThroughFailover);
        const [use] = yield* decodeUse(used);
        return yield* use.mine > 0
          ? Effect.void
          : new SlotsBusy({
              full: use.project >= perProject ? "project" : "pool",
            });
      });
    const release = (holder: string, exit: Exit.Exit<unknown, unknown>) =>
      batch([
        mayStillRun(exit)
          ? sql`update query_slots
              set expires_at = min(expires_at, ${fromNow(LONGEST_STATEMENT_MS)})
              where holder = ${holder}`
          : sql`delete from query_slots where holder = ${holder}`,
      ]).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "A query slot was not released and is held until its lease ends",
            error,
          ),
        ),
      );
    return QuerySlots.of({
      leased: (lane, projectId, read) =>
        Effect.flatMap(random.uuidV4(), (holder) =>
          Effect.acquireUseRelease(
            claim(lane, projectId, holder, {
              perProject: LAKE_SLOTS[lane],
              total: null,
              leaseMs: LEASE_MS,
            }),
            () => read,
            (_claimed, exit) => release(holder, exit),
          ),
        ),
      within: (pool, projectId, query) =>
        Effect.flatMap(random.uuidV4(), (holder) =>
          Effect.acquireUseRelease(
            claim(pool, projectId, holder, {
              ...SLOT_POOLS[pool],
              leaseMs: POOL_LEASE_MS,
            }),
            () => {
              const { statementMs } = SLOT_POOLS[pool];
              return statementMs === null
                ? query.pipe(within(HELD_MS))
                : Effect.interruptible(query).pipe(
                    within(statementMs),
                    Effect.uninterruptible,
                  );
            },
            (_claimed, exit) => release(holder, exit),
          ),
        ),
    });
  }),
).pipe(Layer.provide(WebCryptoLayer));
