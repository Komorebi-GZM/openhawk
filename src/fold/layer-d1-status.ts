import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Clock, Effect, Equal, Layer, Schema } from "effect";

import { D1 } from "../db/d1.ts";
import { CURSOR_ID, StoredPosition } from "../server/storage/basin-cursor.ts";
import { FoldStatus } from "./fold.ts";

const PositionText = Schema.fromJsonString(StoredPosition);

const PositionsRow = Schema.Struct({
  cursor: Schema.NullOr(PositionText),
  lanes: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ projectId: Schema.Finite, position: PositionText }),
    ),
  ),
  deleted: Schema.fromJsonString(Schema.Array(Schema.Finite)),
});
const BlockedRow = Schema.Struct({
  failures: Schema.Finite,
  blockedSince: Schema.DateFromString,
});
const HeldRow = Schema.Struct({
  ...BlockedRow.fields,
  cursor: Schema.NullOr(PositionText),
});
const TotalsRow = Schema.Struct({
  pages: Schema.Finite,
  projects: Schema.Finite,
  rows: Schema.Finite,
  since: Schema.NullOr(Schema.DateFromString),
});

const held = (lane: number | undefined) =>
  lane === undefined
    ? sql`select failures, blocked_since as "blockedSince", cursor
        from basin_fold_status where id = ${CURSOR_ID}`
    : sql`select failures, blocked_since as "blockedSince", state as cursor
        from basin_lanes where project_id = ${lane} and failures > 0`;
const blockLane = (lane: number, error: string, now: string) => sql`
  update basin_lanes set failures = failures + 1, error = ${error},
    blocked_since = coalesce(blocked_since, ${now})
  where project_id = ${lane}
  returning failures, blocked_since as "blockedSince", state as cursor`;

export const FoldStatusD1: Layer.Layer<FoldStatus, never, D1> = Layer.effect(
  FoldStatus,
  Effect.map(D1, ({ batch }) => {
    const read = <Rows, Encoded>(
      rows: Schema.Codec<Rows, Encoded>,
      statement: SQL,
    ) =>
      Effect.flatMap(batch([statement]), ([found]) =>
        Schema.decodeUnknownEffect(rows)(found),
      );
    return {
      positions: Effect.map(
        read(
          Schema.Tuple([PositionsRow]),
          sql`select
            (select state from basin_cursor where id = ${CURSOR_ID}) as cursor,
            (select json_group_array(json_object(
                'projectId', project_id, 'position', state))
              from basin_lanes) as lanes,
            (select json_group_array(project_id) from basin_retention
              where deleted_at is not null) as deleted`,
        ),
        ([found]) => found,
      ),
      dropDeletedLanes: Effect.asVoid(
        batch([
          sql`delete from basin_lanes where project_id in (
            select project_id from basin_retention where deleted_at is not null)`,
        ]),
      ),
      failuresAt: (cursor, lane) =>
        Effect.map(read(Schema.Array(HeldRow), held(lane)), ([row]) =>
          row !== undefined && Equal.equals(row.cursor, cursor)
            ? row.failures
            : 0,
        ),
      block: (error, lane) =>
        Effect.gen(function* () {
          const now = new Date(yield* Clock.currentTimeMillis).toISOString();
          const [row] = yield* read(
            Schema.Array(HeldRow),
            lane === undefined
              ? sql`insert into basin_fold_status
                (id, failures, error, cursor, blocked_since, updated_at)
              values (${CURSOR_ID}, 1, ${error},
                (select state from basin_cursor where id = ${CURSOR_ID}),
                ${now}, ${now})
              on conflict (id) do update set
                failures = iif(basin_fold_status.cursor is excluded.cursor,
                  basin_fold_status.failures + 1, 1),
                error = excluded.error,
                cursor = excluded.cursor,
                updated_at = excluded.updated_at
              returning failures, blocked_since as "blockedSince", cursor`
              : blockLane(lane, error, now),
          );
          return row ?? null;
        }),
      unblock: Effect.map(
        read(
          Schema.Array(BlockedRow),
          sql`delete from basin_fold_status where id = ${CURSOR_ID}
            returning failures, blocked_since as "blockedSince"`,
        ),
        ([row]) => row ?? null,
      ),
      quarantined: Effect.map(
        read(
          Schema.Array(TotalsRow),
          sql`select count(*) as pages, count(distinct project_id) as projects,
              coalesce(sum(rows), 0) as rows, min(quarantined_at) as since
            from basin_fold_quarantine`,
        ),
        ([row]) => row ?? null,
      ),
    };
  }),
);
