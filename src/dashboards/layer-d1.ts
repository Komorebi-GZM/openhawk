import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";

import { batchWhile, D1, untilSettled, valuesOf } from "../db/d1.ts";
import { dashboards } from "../db/tables/sqlite/dashboards.ts";
import { now } from "../db/tables/sqlite/time.ts";
import {
  changeable,
  creationMode,
  DASHBOARD_SETTINGS,
  Dashboards,
  DashboardsUnknown,
  InsightMissing,
  planDashboard,
} from "./dashboards.ts";
import type {
  DashboardChanges,
  InsightChanges,
  NewDashboard,
  NewInsight,
} from "./dashboards.ts";
import { reads } from "./layer-d1-reads.ts";

const Id = Schema.Struct({ id: Schema.Finite });

const Snapshot = Schema.Struct({ stored: Schema.String });
const decodeStored = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      pinned: Schema.BooleanFromBit,
      filters: Schema.Record(Schema.String, Schema.Unknown),
      deleted: Schema.BooleanFromBit,
      tiles: Schema.Array(
        Schema.Struct({
          id: Schema.Finite,
          layouts: Schema.Unknown,
          color: Schema.NullOr(Schema.String),
          deleted: Schema.BooleanFromBit,
        }),
      ),
    }),
  ),
);

const liveAmong = (projectId: number, ids: readonly number[]) => sql`
  dashboards where project_id = ${projectId} and not deleted
    and id in ${valuesOf(ids)}
`;

const allLive = (projectId: number, ids: readonly number[]) => sql`
  (select count(*) from ${liveAmong(projectId, ids)}) = ${new Set(ids).size}
`;

const placeInsight = (
  projectId: number,
  insight: SQL,
  dashboardIds: readonly number[],
) => {
  const live = liveAmong(projectId, dashboardIds);
  return [
    sql`
      update dashboard_tiles set deleted = 1, hidden_with_insight = 0
      where project_id = ${projectId} and insight_id = ${insight}
        and dashboard_id not in (select id from ${live})
    `,
    sql`
      insert into dashboard_tiles (project_id, dashboard_id, insight_id, layouts)
      select project_id, id, ${insight}, '{}' from ${live} order by id
      on conflict (dashboard_id, insight_id) do update set deleted = 0,
        hidden_with_insight = 0
    `,
  ];
};

const hideTiles = (insightId: number) => sql`
  update dashboard_tiles set deleted = 1, hidden_with_insight = 1
  where insight_id = ${insightId} and not deleted
`;

const showTiles = (insightId: number) => sql`
  update dashboard_tiles set deleted = 0, hidden_with_insight = 0
  where insight_id = ${insightId} and hidden_with_insight
`;

const writeTiles = (
  projectId: number,
  id: number,
  { deleted, dashboardIds }: InsightChanges,
) => {
  if (deleted === true) {
    return [hideTiles(id)];
  }
  if (dashboardIds !== undefined) {
    return placeInsight(projectId, sql`${id}`, dashboardIds);
  }
  return deleted === false ? [showTiles(id)] : [];
};

const shownOn = (projectId: number, dashboardId: number) => sql`(
  select insight_id from dashboard_tiles
  where project_id = ${projectId} and dashboard_id = ${dashboardId}
    and not deleted
)`;

const deleteInsights = (projectId: number, dashboardId: number) => sql`
  update insights set deleted = 1
  where project_id = ${projectId} and not deleted
    and id in ${shownOn(projectId, dashboardId)}
    and not exists (
      select 1 from dashboard_tiles t join dashboards d on d.id = t.dashboard_id
      where t.insight_id = insights.id and not t.deleted and not d.deleted)
`;

const restoreInsights = (projectId: number, dashboardId: number) => sql`
  update insights set deleted = 0
  where project_id = ${projectId} and deleted
    and id in ${shownOn(projectId, dashboardId)}
`;

const forgetDashboard = (projectId: number, id: number) =>
  DASHBOARD_SETTINGS.map(
    (name) => sql`
      update projects set settings = json_remove(settings, ${`$.${name}`})
      where id = ${projectId} and settings ->> ${name} = ${id}
    `,
  );

const checkDashboards = (
  { rows, db }: D1["Service"],
  projectId: number,
  ids: readonly number[],
) =>
  Effect.gen(function* () {
    const live = yield* rows(
      Id,
      db
        .select({ id: dashboards.id })
        .from(dashboards)
        .where(
          and(
            eq(dashboards.projectId, projectId),
            sql`not ${dashboards.deleted}`,
            sql`${dashboards.id} in ${valuesOf(ids)}`,
          ),
        ),
    );
    const found = new Set(live.map(({ id }) => id));
    const missing = ids.filter((id) => !found.has(id));
    return yield* missing.length === 0
      ? Effect.void
      : Effect.fail(new DashboardsUnknown({ ids: missing }));
  });

const create = (database: D1["Service"]) => (row: NewDashboard) =>
  Effect.gen(function* () {
    const [added] = yield* database.batch([
      database.db
        .insert(dashboards)
        .values({
          projectId: row.projectId,
          name: row.name,
          description: row.description,
          pinned: row.pinned,
          creationMode: creationMode(row),
          filters: row.filters,
          createdById: row.authorId,
          createdByEmail: row.authorEmail,
        })
        .returning({ id: dashboards.id }),
      sql`
        insert into dashboard_tiles
          (project_id, dashboard_id, insight_id, layouts, color)
        select project_id, (select max(id) from dashboards), insight_id,
          layouts, color
        from dashboard_tiles
        where project_id = ${row.projectId} and dashboard_id = ${row.copyOf}
          and not deleted
        order by id
      `,
    ]);
    const [found] = yield* Schema.decodeUnknownEffect(Schema.Array(Id))(added);
    return (yield* Effect.fromNullishOr(found)).id;
  });

const snapshotOf = (
  projectId: number,
  id: number,
  tileIds: readonly number[],
) => sql`
  select json_object('name', name, 'description', description,
    'pinned', pinned, 'filters', json(filters), 'deleted', deleted, 'tiles', json((
      select json_group_array(json_object('id', id, 'layouts', json(layouts), 'color', color, 'deleted', deleted))
      from (
        select * from dashboard_tiles
        where project_id = ${projectId} and dashboard_id = ${id}
          and id in ${valuesOf(tileIds)}
        order by id
      )
    ))) as stored
  from dashboards where project_id = ${projectId} and id = ${id}
`;

const update =
  (database: D1["Service"]) =>
  (projectId: number, id: number, changes: DashboardChanges) => {
    const snapshot = snapshotOf(
      projectId,
      id,
      (changes.tiles ?? []).map((tile) => tile.id),
    );
    return untilSettled(
      Effect.gen(function* () {
        const [found = []] = yield* database.batch([snapshot]);
        const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(Snapshot))(
          found,
        );
        const current = yield* changeable(
          row === undefined ? undefined : yield* decodeStored(row.stored),
          changes,
        );
        const { dashboard, tiles, deletesInsights, restoresInsights } =
          yield* planDashboard(current, current.tiles, changes);
        return yield* batchWhile(
          database,
          sql`(${snapshot}) = ${row?.stored ?? null}`,
          [
            sql`
              update dashboards set name = ${dashboard.name},
                description = ${dashboard.description},
                pinned = ${dashboard.pinned ? 1 : 0},
                filters = ${dashboard.filters},
                deleted = ${dashboard.deleted ? 1 : 0}
              where project_id = ${projectId} and id = ${id}
            `,
            sql`
              update dashboard_tiles as t set
                layouts = changed.value ->> 'layouts',
                color = changed.value ->> 'color',
                deleted = changed.value ->> 'deleted',
                hidden_with_insight = t.hidden_with_insight
                  and changed.value ->> 'staysHidden'
              from json_each(${JSON.stringify(tiles)}) changed
              where t.id = changed.value ->> 'id' and +t.dashboard_id = ${id}
                and +t.project_id = ${projectId}
            `,
            ...(deletesInsights ? [deleteInsights(projectId, id)] : []),
            ...(restoresInsights ? [restoreInsights(projectId, id)] : []),
            ...(dashboard.deleted ? forgetDashboard(projectId, id) : []),
          ],
        );
      }),
    ).pipe(Effect.asVoid);
  };

const createInsight =
  (database: D1["Service"]) =>
  ({ projectId, dashboardIds, ...row }: NewInsight) =>
    untilSettled(
      Effect.gen(function* () {
        yield* checkDashboards(database, projectId, dashboardIds);
        const written = yield* batchWhile(
          database,
          allLive(projectId, dashboardIds),
          [
            sql`
              insert into insights (project_id, short_id, name, description,
                query, tags, favorited, created_by_id, created_by_email, last_modified_by_id,
                last_modified_by_email)
              values (${projectId}, ${row.shortId}, ${row.name},
                ${row.description}, ${row.query}, ${JSON.stringify(row.tags)},
                ${row.favorited ? 1 : 0}, ${row.authorId},
                ${row.authorEmail}, ${row.authorId}, ${row.authorEmail})
              returning id
            `,
            ...placeInsight(
              projectId,
              sql`(select id from insights
                where project_id = ${projectId} and short_id = ${row.shortId})`,
              dashboardIds,
            ),
          ],
        );
        if (Option.isNone(written)) {
          return Option.none();
        }
        const [added] = yield* Schema.decodeUnknownEffect(Schema.Array(Id))(
          written.value[0],
        );
        return Option.some((yield* Effect.fromNullishOr(added)).id);
      }),
    );

const updateInsight =
  (database: D1["Service"]) =>
  (projectId: number, id: number, changes: InsightChanges) => {
    const { dashboardIds = [] } = changes;
    return untilSettled(
      Effect.gen(function* () {
        yield* checkDashboards(database, projectId, dashboardIds);
        const found = yield* reads(database).insight({
          projectId,
          id,
          shortId: String(id),
          withDeleted: changes.deleted === false,
        });
        if (!Option.exists(found, (own) => own.id === id)) {
          return yield* new InsightMissing();
        }
        return yield* batchWhile(
          database,
          sql`${allLive(projectId, dashboardIds)} and exists (
            select 1 from insights
            where project_id = ${projectId} and id = ${id}
              and (not deleted or ${changes.deleted === false ? 1 : 0})
          )`,
          [
            sql`
              update insights set
                name = coalesce(${changes.name ?? null}, name),
                description = coalesce(${changes.description ?? null}, description),
                query = case when ${changes.query === undefined ? 1 : 0}
                  then query else ${changes.query ?? null} end,
                tags = coalesce(${changes.tags === undefined ? null : JSON.stringify(changes.tags)}, tags),
                favorited = coalesce(${changes.favorited === undefined ? null : Number(changes.favorited)}, favorited),
                deleted = coalesce(${changes.deleted === undefined ? null : Number(changes.deleted)}, deleted),
                last_modified_at = ${now},
                last_modified_by_id = ${changes.authorId},
                last_modified_by_email = ${changes.authorEmail}
              where project_id = ${projectId} and id = ${id}
            `,
            ...writeTiles(projectId, id, changes),
          ],
        );
      }),
    ).pipe(Effect.asVoid);
  };

export const DashboardsD1 = Layer.effect(
  Dashboards,
  Effect.map(D1, (database) =>
    Dashboards.of({
      ...reads(database),
      create: create(database),
      update: update(database),
      createInsight: createInsight(database),
      updateInsight: updateInsight(database),
    }),
  ),
);
