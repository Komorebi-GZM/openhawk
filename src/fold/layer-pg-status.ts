import { Effect, Layer } from "effect";

import { Sql } from "../db/pg.ts";
import { CURSOR_ID } from "../server/storage/basin-cursor.ts";
import type { Position } from "../server/storage/basin-page.ts";
import { FoldStatus } from "./fold.ts";
import type { BlockedFold, Positions, QuarantineTotals } from "./fold.ts";

type Held = BlockedFold & { readonly cursor: Position | null };

const blockLane = (sql: Sql, lane: number, error: string) => sql<Held>`
  update basin_lanes set failures = failures + 1, error = ${error},
    blocked_since = coalesce(blocked_since, now())
  where project_id = ${lane}
  returning failures, blocked_since as "blockedSince", state as cursor`;

export const FoldStatusPg: Layer.Layer<FoldStatus, never, Sql> = Layer.effect(
  FoldStatus,
  Effect.map(Sql, (sql) => ({
    positions: Effect.flatMap(
      sql<Positions>`
        select (select state from basin_cursor where id = ${CURSOR_ID}) as cursor,
          (select coalesce(jsonb_agg(jsonb_build_object(
              'projectId', project_id, 'position', state)), '[]')
            from basin_lanes) as lanes,
          (select coalesce(jsonb_agg(project_id), '[]') from basin_retention
            where deleted_at is not null) as deleted`,
      ([found]) =>
        found === undefined ? Effect.die("no row") : Effect.succeed(found),
    ),
    dropDeletedLanes: Effect.asVoid(sql`
      delete from basin_lanes where project_id in (
        select project_id from basin_retention where deleted_at is not null)`),
    failuresAt: (expected, lane) =>
      Effect.map(
        sql<{ readonly failures: number }>`
          select openhawk_position_failures(
            ${JSON.stringify({ cursor: CURSOR_ID, expected, lane })}::jsonb) as failures`,
        ([row]) => row?.failures ?? 0,
      ),
    block: (error, lane) =>
      Effect.map(
        lane === undefined
          ? sql<Held>`
          insert into basin_fold_status (id, failures, error, cursor, blocked_since, updated_at)
          values (${CURSOR_ID}, 1, ${error}, (select state from basin_cursor where id=${CURSOR_ID}), now(), now())
          on conflict (id) do update set
            failures = case when basin_fold_status.cursor is not distinct from excluded.cursor
              then basin_fold_status.failures + 1 else 1 end,
            error = excluded.error,
            cursor = excluded.cursor,
            updated_at = excluded.updated_at
          returning failures, blocked_since as "blockedSince", cursor`
          : blockLane(sql, lane, error),
        ([row]) => row ?? null,
      ),
    unblock: Effect.map(
      sql<BlockedFold>`
        delete from basin_fold_status where id=${CURSOR_ID}
        returning failures, blocked_since as "blockedSince"`,
      ([row]) => row ?? null,
    ),
    quarantined: Effect.map(
      sql<QuarantineTotals>`
        select count(*)::int as pages, count(distinct project_id)::int as projects,
          coalesce(sum(rows), 0)::int as rows, min(quarantined_at) as since
        from basin_fold_quarantine`,
      ([row]) => row ?? null,
    ),
  })),
);
