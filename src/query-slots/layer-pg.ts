import { Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";

import { Sql } from "../db/pg.ts";
import { retryThroughFailover } from "../server/ingest/failover-retry.ts";
import { WebCryptoLayer } from "../server/lib/crypto.ts";
import {
  LAKE_SLOTS,
  LEASE_MS,
  QuerySlots,
  SLOT_POOLS,
  SlotsBusy,
} from "./query-slots.ts";
import type { Lane } from "./query-slots.ts";

export const QuerySlotsPg = Layer.effect(
  QuerySlots,
  Effect.gen(function* () {
    const sql = yield* Sql;
    const random = yield* SecureRandom.SecureRandom;
    const claim = (lock: string, slots: number) => sql`
      select slot from generate_series(0, ${slots - 1}) as slot
      where pg_try_advisory_xact_lock(hashtext(${lock}::text), slot)
      limit 1
    `;
    const claimLease = (lane: Lane, projectId: number, holder: string) =>
      sql<{ readonly slot: number | null; readonly open: number }>`
        with mine as materialized (
          select slot from query_slots
          where project_id = ${projectId} and holder = ${holder}::uuid
        ), free as materialized (
          select each.slot
          from generate_series(0, ${LAKE_SLOTS[lane] - 1}) as each(slot)
          where not exists (select 1 from mine)
            and not exists (
              select 1 from query_slots held
              where held.project_id = ${projectId} and held.lane = ${lane}
                and held.slot = each.slot and held.expires_at > now()
            )
        ), chosen as materialized (
          select slot from free
          where pg_try_advisory_xact_lock(
            hashtext(${`openhawk-lake-slots:${lane}:${projectId}`}::text), slot)
          limit 1
        ), claimed as (
          insert into query_slots (project_id, lane, slot, holder, expires_at)
          select ${projectId}, ${lane}, slot, ${holder}::uuid,
            now() + ${`${LEASE_MS}ms`}::interval
          from chosen
          on conflict (project_id, lane, slot) do update
            set holder = excluded.holder, expires_at = excluded.expires_at
            where query_slots.expires_at <= now()
          returning slot
        )
        select
          (select slot from mine union all select slot from claimed) as slot,
          (select count(*)::int from free) as open
      `.pipe(
        retryThroughFailover,
        Effect.repeat({
          times: LAKE_SLOTS[lane],
          until: ([claimed]) => claimed?.slot !== null || claimed.open === 0,
        }),
        Effect.filterOrFail(
          ([claimed]) => claimed?.slot !== null,
          () => new SlotsBusy({ full: "project" }),
        ),
      );
    return QuerySlots.of({
      leased: (lane, projectId, read) =>
        Effect.flatMap(random.uuidV4(), (holder) =>
          Effect.acquireUseRelease(
            claimLease(lane, projectId, holder),
            () => read,
            () =>
              Effect.ignore(
                sql`
                  delete from query_slots
                  where project_id = ${projectId} and holder = ${holder}::uuid
                `,
                {
                  log: "Warn",
                  message:
                    "A query slot was not released and is held until its lease ends",
                },
              ),
          ),
        ),
      within: (pool, projectId, query) => {
        const { total, perProject, statementMs } = SLOT_POOLS[pool];
        return sql.withTransaction(
          Effect.gen(function* () {
            const own = yield* claim(
              `openhawk-${pool}-project-slots:${projectId}`,
              perProject,
            );
            if (own.length === 0) {
              return yield* new SlotsBusy({ full: "project" });
            }
            const slot = yield* claim(`openhawk-${pool}-slots`, total);
            if (slot.length === 0) {
              return yield* new SlotsBusy({ full: "pool" });
            }
            if (statementMs !== null) {
              yield* sql.unsafe(
                `set local statement_timeout = '${statementMs}ms'`,
              );
            }
            return yield* query;
          }),
        );
      },
    });
  }),
).pipe(Layer.provide(WebCryptoLayer));
