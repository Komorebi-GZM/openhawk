import { Effect, Layer, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { Sql } from "../db/pg.ts";
import {
  changeable,
  creationMode,
  DASHBOARD_SETTINGS,
  Dashboards,
  DashboardsUnknown,
  InsightMissing,
  planDashboard,
  TileRecord,
} from "./dashboards.ts";
import type {
  DashboardChanges,
  InsightChanges,
  NewDashboard,
  NewInsight,
} from "./dashboards.ts";
import { insertInsight } from "./layer-pg-provision.ts";
import { bigints, reads, tileColumns } from "./layer-pg-reads.ts";

const Id = Schema.Struct({ id: Schema.Finite });

const placeInsight = (
  sql: Sql,
  projectId: number,
  insightId: number,
  dashboardIds: readonly number[],
) => sql`
  with wanted as (
    select d.id from dashboards d
    where d.project_id = ${projectId} and not d.deleted
      and d.id = any(${bigints(dashboardIds)}::bigint[])
  ),
  dropped as (
    update dashboard_tiles set deleted = true, hidden_with_insight = false
    where project_id = ${projectId} and insight_id = ${insightId}
      and dashboard_id not in (select id from wanted)
  )
  insert into dashboard_tiles (project_id, dashboard_id, insight_id, layouts)
  select ${projectId}, id, ${insightId}, '{}'::jsonb from wanted
  on conflict (dashboard_id, insight_id) do update set deleted = false,
    hidden_with_insight = false
`;

const hideTiles = (sql: Sql, insightId: number) => sql`
  update dashboard_tiles set deleted = true, hidden_with_insight = true
  where insight_id = ${insightId} and not deleted
`;

const showTiles = (sql: Sql, insightId: number) => sql`
  update dashboard_tiles set deleted = false, hidden_with_insight = false
  where insight_id = ${insightId} and hidden_with_insight
`;

const writeTiles = (
  sql: Sql,
  projectId: number,
  id: number,
  { deleted, dashboardIds }: InsightChanges,
) => {
  if (deleted === true) {
    return hideTiles(sql, id);
  }
  if (dashboardIds !== undefined) {
    return placeInsight(sql, projectId, id, dashboardIds);
  }
  return deleted === false ? showTiles(sql, id) : Effect.void;
};

const lockInsights = (sql: Sql, projectId: number, dashboardId: number) => sql`
  select id from insights
  where project_id = ${projectId} and id in (
    select insight_id from dashboard_tiles
    where project_id = ${projectId} and dashboard_id = ${dashboardId}
      and not deleted)
  order by id
  for update
`;

const deleteInsights = (
  sql: Sql,
  projectId: number,
  dashboardId: number,
) => sql`
  update insights set deleted = true
  where project_id = ${projectId} and not deleted and id in (
    select insight_id from dashboard_tiles
    where project_id = ${projectId} and dashboard_id = ${dashboardId}
      and not deleted)
    and not exists (
      select 1 from dashboard_tiles t join dashboards d on d.id = t.dashboard_id
      where t.insight_id = insights.id and not t.deleted and not d.deleted)
`;

const restoreInsights = (
  sql: Sql,
  projectId: number,
  dashboardId: number,
) => sql`
  update insights set deleted = false
  where project_id = ${projectId} and deleted and id in (
    select insight_id from dashboard_tiles
    where project_id = ${projectId} and dashboard_id = ${dashboardId}
      and not deleted)
`;

const forgetDashboard = (sql: Sql, projectId: number, id: number) =>
  Effect.forEach(
    DASHBOARD_SETTINGS,
    (name) => sql`
      update projects set settings = settings - ${name}::text
      where id = ${projectId}
        and settings -> ${name}::text = to_jsonb(${id}::bigint)
    `,
    { discard: true },
  );

const checkDashboards = (sql: Sql, projectId: number, ids: readonly number[]) =>
  Effect.gen(function* () {
    const live = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Id,
      execute: () => sql`
        select id::float8 as id from dashboards
        where project_id = ${projectId} and not deleted
          and id = any(${bigints(ids)}::bigint[])
        order by id
        for update
      `,
    })();
    const found = new Set(live.map(({ id }) => id));
    const missing = ids.filter((id) => !found.has(id));
    return yield* missing.length === 0
      ? Effect.void
      : Effect.fail(new DashboardsUnknown({ ids: missing }));
  });

const create = (sql: Sql) => (row: NewDashboard) =>
  Effect.map(
    SqlSchema.findOne({
      Request: Schema.Void,
      Result: Id,
      execute: () => sql`
          with added as (
            insert into dashboards
              (project_id, name, description, pinned, creation_mode, filters,
                created_by_id, created_by_email)
            values (${row.projectId}, ${row.name}, ${row.description}, ${row.pinned},
              ${creationMode(row)}, ${JSON.stringify(row.filters)}::jsonb,
              ${row.authorId}, ${row.authorEmail})
            returning id
          ),
          copied as (
            insert into dashboard_tiles
              (project_id, dashboard_id, insight_id, layouts, color)
            select t.project_id, added.id, t.insight_id, t.layouts, t.color
            from dashboard_tiles t cross join added
            where t.project_id = ${row.projectId}
              and t.dashboard_id = ${row.copyOf} and not t.deleted
            order by t.id
          )
          select id::float8 as id from added
        `,
    })(),
    ({ id }) => id,
  );

const update =
  (sql: Sql) => (projectId: number, id: number, changes: DashboardChanges) =>
    sql.withTransaction(
      Effect.gen(function* applyChanges() {
        if (changes.deleted !== undefined) {
          yield* lockInsights(sql, projectId, id);
        }
        yield* sql`
          select id from dashboards
          where project_id = ${projectId} and id = ${id}
          for update
        `;
        const row = yield* changeable(
          Option.getOrUndefined(yield* reads(sql).get(projectId, id, true)),
          changes,
        );
        const tiles = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: TileRecord,
          execute: () => sql`
            select ${tileColumns(sql)} from dashboard_tiles
            where project_id = ${projectId} and dashboard_id = ${id}
            order by id
            for update
          `,
        })();
        const plan = yield* planDashboard(row, tiles, changes);
        yield* sql`
          update dashboards set name = ${plan.dashboard.name},
            description = ${plan.dashboard.description},
            pinned = ${plan.dashboard.pinned},
            filters = ${plan.dashboard.filters}::jsonb,
            deleted = ${plan.dashboard.deleted}
          where project_id = ${projectId} and id = ${id}
        `;
        yield* Effect.forEach(
          plan.tiles,
          (tile) => sql`
            update dashboard_tiles set layouts = ${tile.layouts}::jsonb,
              color = ${tile.color}, deleted = ${tile.deleted},
              hidden_with_insight = hidden_with_insight and ${tile.staysHidden}
            where project_id = ${projectId}
              and dashboard_id = ${id} and id = ${tile.id}
          `,
          { discard: true },
        );
        if (plan.deletesInsights) {
          yield* deleteInsights(sql, projectId, id);
        }
        if (plan.restoresInsights) {
          yield* restoreInsights(sql, projectId, id);
        }
        if (plan.dashboard.deleted) {
          yield* forgetDashboard(sql, projectId, id);
        }
      }),
    );

const createInsight = (sql: Sql) => (insight: NewInsight) =>
  sql.withTransaction(
    Effect.gen(function* insert() {
      const { projectId, dashboardIds } = insight;
      yield* checkDashboards(sql, projectId, dashboardIds);
      const id = yield* insertInsight(sql, insight);
      yield* placeInsight(sql, projectId, id, dashboardIds);
      return id;
    }),
  );

const updateInsight =
  (sql: Sql) => (projectId: number, id: number, changes: InsightChanges) =>
    sql
      .withTransaction(
        Effect.gen(function* apply() {
          yield* sql`
          select id from insights
          where project_id = ${projectId} and id = ${id}
          for update
        `;
          if (changes.dashboardIds !== undefined) {
            yield* checkDashboards(sql, projectId, changes.dashboardIds);
          }
          const changed = yield* SqlSchema.findAll({
            Request: Schema.Void,
            Result: Id,
            execute: () => sql`
            update insights set
              name = coalesce(${changes.name ?? null}, name),
              description = coalesce(${changes.description ?? null}, description),
              query = case when ${changes.query === undefined}
                then query else ${changes.query ?? null}::jsonb end,
              tags = coalesce(${changes.tags === undefined ? null : JSON.stringify(changes.tags)}::jsonb, tags),
              favorited = coalesce(${changes.favorited ?? null}, favorited),
              deleted = coalesce(${changes.deleted ?? null}, deleted),
              last_modified_at = now(),
              last_modified_by_id = ${changes.authorId},
              last_modified_by_email = ${changes.authorEmail}
            where project_id = ${projectId} and id = ${id}
              and (not deleted or ${changes.deleted === false})
            returning id::float8 as id
          `,
          })();
          if (changed.length === 0) {
            return yield* new InsightMissing();
          }
          return yield* writeTiles(sql, projectId, id, changes);
        }),
      )
      .pipe(Effect.asVoid);

export const DashboardsPg = Layer.effect(
  Dashboards,
  Effect.map(Sql, (sql) =>
    Dashboards.of({
      ...reads(sql),
      create: create(sql),
      update: update(sql),
      createInsight: createInsight(sql),
      updateInsight: updateInsight(sql),
    }),
  ),
);
