import { and, asc, count, desc, eq, inArray, not, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Array, Effect, Schema } from "effect";

import { valuesOf } from "../db/d1.ts";
import type { D1 } from "../db/d1.ts";
import {
  dashboards,
  dashboardTiles,
  insights,
} from "../db/tables/sqlite/dashboards.ts";
import {
  DashboardRecord,
  InsightRecord,
  InsightText,
  TileRecord,
} from "./dashboards.ts";
import type {
  InsightFilter,
  InsightPage,
  InsightRef,
  Page,
} from "./dashboards.ts";

const dashboard = {
  id: dashboards.id,
  name: dashboards.name,
  description: dashboards.description,
  pinned: dashboards.pinned,
  creationMode: dashboards.creationMode,
  filters: dashboards.filters,
  createdById: dashboards.createdById,
  createdByEmail: dashboards.createdByEmail,
  deleted: dashboards.deleted,
  createdAt: dashboards.createdAt,
};

const insight = {
  id: insights.id,
  shortId: insights.shortId,
  name: insights.name,
  description: insights.description,
  query: insights.query,
  tags: insights.tags,
  favorited: insights.favorited,
  createdById: insights.createdById,
  createdByEmail: insights.createdByEmail,
  lastModifiedById: insights.lastModifiedById,
  lastModifiedByEmail: insights.lastModifiedByEmail,
  deleted: insights.deleted,
  createdAt: insights.createdAt,
  lastModifiedAt: insights.lastModifiedAt,
};

const tile = {
  id: dashboardTiles.id,
  dashboardId: dashboardTiles.dashboardId,
  insightId: dashboardTiles.insightId,
  layouts: dashboardTiles.layouts,
  color: dashboardTiles.color,
  deleted: dashboardTiles.deleted,
};

const filtered = ({
  projectId,
  shortId,
  dashboardIds,
  ids,
  createdByIds,
  tags,
  favorited,
  created,
  modified,
}: InsightFilter) =>
  and(
    eq(insights.projectId, projectId),
    eq(insights.deleted, false),
    shortId === null ? undefined : eq(insights.shortId, shortId),
    dashboardIds === null
      ? undefined
      : sql`not exists (
          select 1 from ${valuesOf(dashboardIds)} wanted
          where wanted.value not in (
            select t.dashboard_id from dashboard_tiles t
            join dashboards d on d.id = t.dashboard_id
            where t.insight_id = ${insights.id}
              and not t.deleted and not d.deleted
          )
        )`,
    ids === null ? undefined : inArray(insights.id, valuesOf(ids)),
    createdByIds === null
      ? undefined
      : inArray(insights.createdById, valuesOf(createdByIds)),
    tags === null
      ? undefined
      : sql`exists (
          select 1 from json_each(${insights.tags}) tag
          where tag.value in ${valuesOf(tags)}
        )`,
    favorited ? eq(insights.favorited, true) : undefined,
    created.after === null
      ? undefined
      : sql`${insights.createdAt} > ${created.after}`,
    created.before === null
      ? undefined
      : sql`${insights.createdAt} < ${created.before}`,
    modified.after === null
      ? undefined
      : sql`${insights.lastModifiedAt} > ${modified.after}`,
    modified.before === null
      ? undefined
      : sql`${insights.lastModifiedAt} < ${modified.before}`,
  );

export const reads = ({ db, rows }: D1["Service"]) => {
  const total = (table: SQLiteTable, condition: SQL | undefined) =>
    Effect.flatMap(
      rows(
        Schema.Struct({ total: Schema.Finite }),
        db.select({ total: count() }).from(table).where(condition),
      ),
      (found) =>
        Effect.map(Effect.fromOption(Array.head(found)), (row) => row.total),
    );
  return {
    page: (projectId: number, { limit, offset }: Page) =>
      rows(
        DashboardRecord,
        db
          .select(dashboard)
          .from(dashboards)
          .where(
            and(
              eq(dashboards.projectId, projectId),
              eq(dashboards.deleted, false),
            ),
          )
          .orderBy(
            desc(dashboards.pinned),
            asc(dashboards.name),
            asc(dashboards.id),
          )
          .limit(limit)
          .offset(offset),
      ),
    count: (projectId: number) =>
      total(
        dashboards,
        and(eq(dashboards.projectId, projectId), eq(dashboards.deleted, false)),
      ),
    get: (projectId: number, id: number, withDeleted: boolean) =>
      Effect.map(
        rows(
          DashboardRecord,
          db
            .select(dashboard)
            .from(dashboards)
            .where(
              and(
                eq(dashboards.projectId, projectId),
                eq(dashboards.id, id),
                withDeleted ? undefined : eq(dashboards.deleted, false),
              ),
            ),
        ),
        Array.head,
      ),
    tiles: (projectId: number, id: number) =>
      rows(
        TileRecord,
        db
          .select(tile)
          .from(dashboardTiles)
          .where(
            and(
              eq(dashboardTiles.projectId, projectId),
              eq(dashboardTiles.dashboardId, id),
              not(dashboardTiles.deleted),
              sql`exists (
                select 1 from insights i
                where i.id = dashboard_tiles.insight_id
                  and i.project_id = ${projectId} and not i.deleted
              )`,
            ),
          )
          .orderBy(
            sql`coalesce(${dashboardTiles.layouts} ->> '$.sm.y', 2147483647)`,
            sql`coalesce(${dashboardTiles.layouts} ->> '$.sm.x', 0)`,
            asc(dashboardTiles.id),
          ),
      ),
    insightPage: (
      filter: InsightFilter,
      { limit, offset, order: { field, descending } }: InsightPage,
    ) =>
      rows(
        InsightRecord,
        db
          .select(insight)
          .from(insights)
          .where(filtered(filter))
          .orderBy(
            (descending ? desc : asc)(insights[field]),
            desc(insights.id),
          )
          .limit(limit)
          .offset(offset),
      ),
    countInsights: (filter: InsightFilter) => total(insights, filtered(filter)),
    insightTexts: (filter: InsightFilter) =>
      rows(
        InsightText,
        db
          .select({
            id: insights.id,
            name: insights.name,
            description: insights.description,
            tags: insights.tags,
          })
          .from(insights)
          .where(filtered(filter)),
      ),
    insight: ({ projectId, id, shortId, withDeleted }: InsightRef) =>
      Effect.map(
        rows(
          InsightRecord,
          db
            .select(insight)
            .from(insights)
            .where(
              and(
                eq(insights.projectId, projectId),
                or(
                  id === null ? undefined : eq(insights.id, id),
                  eq(insights.shortId, shortId),
                ),
                withDeleted ? undefined : eq(insights.deleted, false),
              ),
            )
            .orderBy(sql`${insights.id} = ${id} desc`)
            .limit(1),
        ),
        Array.head,
      ),
    insights: (projectId: number, ids: readonly number[]) =>
      rows(
        InsightRecord,
        db
          .select(insight)
          .from(insights)
          .where(
            and(
              eq(insights.projectId, projectId),
              eq(insights.deleted, false),
              inArray(insights.id, valuesOf(ids)),
            ),
          ),
      ),
    tilesOf: (projectId: number, insightIds: readonly number[]) =>
      rows(
        TileRecord,
        db
          .select(tile)
          .from(dashboardTiles)
          .where(
            and(
              eq(dashboardTiles.projectId, projectId),
              inArray(dashboardTiles.insightId, valuesOf(insightIds)),
              sql`exists (
                select 1 from dashboards d
                where d.id = dashboard_tiles.dashboard_id
                  and d.project_id = ${projectId} and not d.deleted
              )`,
            ),
          )
          .orderBy(asc(dashboardTiles.id)),
      ),
  };
};
