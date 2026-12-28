import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import type { Sql } from "../db/pg.ts";
import {
  DashboardRecord,
  InsightRecord,
  InsightText,
  TileRecord,
} from "./dashboards.ts";
import type {
  InsightFilter,
  InsightOrder,
  InsightPage,
  InsightRef,
  Page,
} from "./dashboards.ts";

const Count = Schema.Struct({ count: Schema.Finite });

export const bigints = (ids: readonly number[]) => `{${ids.join(",")}}`;

const dashboardColumns = (
  sql: Sql,
) => sql`id::float8 as id, name, description, pinned,
  creation_mode as "creationMode", filters, created_by_id as "createdById",
  created_by_email as "createdByEmail", deleted, created_at as "createdAt"`;

const insightColumns = (
  sql: Sql,
) => sql`id::float8 as id, short_id as "shortId", name,
  description, query, tags, favorited, created_by_id as "createdById",
  created_by_email as "createdByEmail",
  last_modified_by_id as "lastModifiedById",
  last_modified_by_email as "lastModifiedByEmail", deleted,
  created_at as "createdAt", last_modified_at as "lastModifiedAt"`;

export const tileColumns = (
  sql: Sql,
) => sql`id::float8 as id, dashboard_id::float8 as "dashboardId",
  insight_id::float8 as "insightId", layouts, color, deleted`;

const texts = (values: readonly string[] | null) =>
  values === null ? null : JSON.stringify(values);

const ordered = (sql: Sql, { field, descending }: InsightOrder) => {
  const column = {
    createdAt: sql`created_at`,
    lastModifiedAt: sql`last_modified_at`,
    name: sql`name collate "C"`,
  }[field];
  return descending ? sql`${column} desc, id desc` : sql`${column}, id desc`;
};

const filtered = (
  sql: Sql,
  { projectId, shortId, created, modified, favorited, ...lists }: InsightFilter,
) => {
  const wanted =
    lists.dashboardIds === null ? null : bigints(lists.dashboardIds);
  const ids = lists.ids === null ? null : bigints(lists.ids);
  const authors = texts(lists.createdByIds);
  const tags = texts(lists.tags);
  return sql`
    project_id = ${projectId} and not deleted
    and (${shortId}::text is null or short_id = ${shortId})
    and (${wanted}::bigint[] is null or ${wanted}::bigint[] <@ array(
      select t.dashboard_id::bigint from dashboard_tiles t
      join dashboards d on d.id = t.dashboard_id
      where t.insight_id = i.id and not t.deleted and not d.deleted
    ))
    and (${ids}::bigint[] is null or id = any(${ids}::bigint[]))
    and (${authors}::jsonb is null
      or created_by_id in (select jsonb_array_elements_text(${authors}::jsonb)))
    and (${tags}::jsonb is null or exists (
      select 1 from jsonb_array_elements_text(tags) tag
      where tag in (select jsonb_array_elements_text(${tags}::jsonb))))
    and (favorited or not ${favorited}::boolean)
    and (${created.after}::timestamptz is null
      or created_at > ${created.after}::timestamptz)
    and (${created.before}::timestamptz is null
      or created_at < ${created.before}::timestamptz)
    and (${modified.after}::timestamptz is null
      or last_modified_at > ${modified.after}::timestamptz)
    and (${modified.before}::timestamptz is null
      or last_modified_at < ${modified.before}::timestamptz)
  `;
};

export const reads = (sql: Sql) => ({
  page: (projectId: number, { limit, offset }: Page) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: DashboardRecord,
      execute: () => sql`
        select ${dashboardColumns(sql)} from dashboards
        where project_id = ${projectId} and not deleted
        order by pinned desc, name, id
        limit ${limit} offset ${offset}
      `,
    })(),
  count: (projectId: number) =>
    Effect.map(
      SqlSchema.findOne({
        Request: Schema.Void,
        Result: Count,
        execute: () => sql`
          select count(*)::int as count from dashboards
          where project_id = ${projectId} and not deleted
        `,
      })(),
      ({ count }) => count,
    ),
  get: (projectId: number, id: number, withDeleted: boolean) =>
    SqlSchema.findOneOption({
      Request: Schema.Void,
      Result: DashboardRecord,
      execute: () => sql`
        select ${dashboardColumns(sql)} from dashboards
        where project_id = ${projectId} and id = ${id}
          and (${withDeleted} or not deleted)
      `,
    })(),
  tiles: (projectId: number, id: number) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: TileRecord,
      execute: () => sql`
        select ${tileColumns(sql)} from dashboard_tiles t
        where project_id = ${projectId} and dashboard_id = ${id}
          and not deleted
          and exists (
            select 1 from insights i where i.id = t.insight_id and not i.deleted
          )
        order by coalesce((layouts->'sm'->>'y')::int, 2147483647),
          coalesce((layouts->'sm'->>'x')::int, 0), id
      `,
    })(),
  insightPage: (filter: InsightFilter, { limit, offset, order }: InsightPage) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: InsightRecord,
      execute: () => sql`
        select ${insightColumns(sql)} from insights i
        where ${filtered(sql, filter)}
        order by ${ordered(sql, order)}
        limit ${limit} offset ${offset}
      `,
    })(),
  countInsights: (filter: InsightFilter) =>
    Effect.map(
      SqlSchema.findOne({
        Request: Schema.Void,
        Result: Count,
        execute: () => sql`
          select count(*)::int as count from insights i
          where ${filtered(sql, filter)}
        `,
      })(),
      ({ count }) => count,
    ),
  insightTexts: (filter: InsightFilter) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: InsightText,
      execute: () => sql`
        select id::float8 as id, name, description, tags from insights i
        where ${filtered(sql, filter)}
      `,
    })(),
  insight: ({ projectId, id, shortId, withDeleted }: InsightRef) =>
    SqlSchema.findOneOption({
      Request: Schema.Void,
      Result: InsightRecord,
      execute: () => sql`
        select ${insightColumns(sql)} from insights
        where project_id = ${projectId}
          and (id = ${id} or short_id = ${shortId})
          and (${withDeleted} or not deleted)
        order by id = ${id} desc
        limit 1
      `,
    })(),
  insights: (projectId: number, ids: readonly number[]) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: InsightRecord,
      execute: () => sql`
        select ${insightColumns(sql)} from insights
        where project_id = ${projectId} and not deleted
          and id = any(${bigints(ids)}::bigint[])
      `,
    })(),
  tilesOf: (projectId: number, insightIds: readonly number[]) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: TileRecord,
      execute: () => sql`
        select ${tileColumns(sql)} from dashboard_tiles t
        where project_id = ${projectId}
          and insight_id = any(${bigints(insightIds)}::bigint[])
          and exists (
            select 1 from dashboards d where d.id = t.dashboard_id and not d.deleted
          )
        order by id
      `,
    })(),
});
