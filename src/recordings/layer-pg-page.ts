import { Schema } from "effect";
import type { Statement } from "effect/sql";
import { SqlSchema } from "effect/sql";

import { orUnreadablePattern } from "../db/pg.ts";
import type { Sql } from "../db/pg.ts";
import {
  columnHolds,
  filtered,
  propertyHolds,
} from "../persons/layer-pg-filters.ts";
import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { DISTINCT_ID, heldByAny } from "../server/api/person-filters.ts";
import type { RecordingOrder } from "../server/api/recording-order.ts";
import { isStoredOrder, ListedRow } from "./recordings.ts";
import type { RecordingPage, StoredOrder } from "./recordings.ts";

const erasureOf = (sql: Sql) => sql`
  select 1 from replay_erasures d
  where d.project_id = r.project_id and d.session_id = r.session_id
`;

export const notDeleted = (sql: Sql) => sql`not exists (${erasureOf(sql)})`;

const notDeletedPerRow = (sql: Sql) =>
  sql`not exists (${erasureOf(sql)} offset 0)`;

export const recordingColumns = (sql: Sql) => sql`
  r.session_id as "sessionId", r.distinct_id as "distinctId",
  r.first_timestamp as "firstTimestamp",
  r.last_timestamp as "lastTimestamp", r.created_at as "createdAt",
  r.retention_period_days as "retentionDays"
`;

const personFilter = (
  sql: Sql,
  { projectId, personUuid, distinctIds }: RecordingPage,
) => {
  if (distinctIds.length === 0) {
    return personUuid === null
      ? sql``
      : sql`and r.distinct_id in (
          select distinct_id from person_distinct_ids
          where project_id = ${projectId} and person_id = ${personUuid}::uuid)`;
  }
  const asked = sql`select jsonb_array_elements_text(${JSON.stringify(distinctIds)}::jsonb)`;
  return sql`and r.distinct_id = any(array(
    ${asked}
    union
    select distinct_id from person_distinct_ids
    where project_id = ${projectId} and person_id in (
      select person_id from person_distinct_ids
      where project_id = ${projectId} and distinct_id in (${asked})
      union all select ${personUuid}::uuid)))`;
};

const visited = (sql: Sql, each: PersonPropertyFilter) => {
  const { filter, negated } = heldByAny(each);
  return sql`${negated ? sql`not` : sql``} exists (
    select 1 from session_recording_blocks sb
    where sb.project_id = r.project_id and sb.session_id = r.session_id
      and ${columnHolds(sql, filter, sql`sb.first_url`)})`;
};

const pageFilter = (sql: Sql, page: RecordingPage) =>
  page.pageFilters.length === 0
    ? sql``
    : sql`and ${sql.and(page.pageFilters.map((each) => visited(sql, each)))}`;

const byDistinctId = (sql: Sql, filters: readonly PersonPropertyFilter[]) =>
  filters
    .filter(({ key }) => key === DISTINCT_ID)
    .map((each) => {
      const { filter, negated } = heldByAny(each);
      return sql`${negated ? sql`not` : sql``} (
        ${columnHolds(sql, filter, sql`r.distinct_id`)}
        or exists (
          select 1 from person_distinct_ids pd
          join person_distinct_ids own on own.person_id = pd.person_id
          where pd.project_id = r.project_id
            and pd.distinct_id = r.distinct_id
            and ${columnHolds(sql, filter, sql`own.distinct_id`)}))`;
    });

const onProperty = ({ key }: PersonPropertyFilter) => key !== DISTINCT_ID;

const ownerPasses = (sql: Sql, filters: readonly PersonPropertyFilter[]) =>
  sql`exists (
    select 1 from (
      select coalesce((
        select p.properties from person_distinct_ids pd
        join persons p on p.id = pd.person_id
          and p.project_id = pd.project_id
        where pd.project_id = r.project_id
          and pd.distinct_id = r.distinct_id
      ), '{}'::jsonb) as properties
    ) p
    where true ${filtered(sql, filters)})`;

const ownerFilter = (sql: Sql, { personFilters }: RecordingPage) => {
  const properties = personFilters.filter((filter) => onProperty(filter));
  return personFilters.length === 0
    ? sql``
    : sql`and ${sql.and([
        ...byDistinctId(sql, personFilters),
        ...(properties.length === 0 ? [] : [ownerPasses(sql, properties)]),
      ])}`;
};

const anyOwner = (sql: Sql, filters: readonly PersonPropertyFilter[]) => {
  const properties = filters.filter((filter) => onProperty(filter));
  const held = properties
    .map((each) => heldByAny(each))
    .filter(({ negated }) => !negated);
  const unheld = properties.filter((filter) => heldByAny(filter).negated);
  return [
    ...byDistinctId(sql, filters),
    ...(held.length === 0
      ? []
      : [
          sql`exists (
            select 1 from person_distinct_ids pd
            join persons p on p.id = pd.person_id
              and p.project_id = pd.project_id
            where pd.project_id = r.project_id
              and pd.distinct_id = r.distinct_id
              and ${sql.or(held.map(({ filter }) => propertyHolds(sql, filter)))})`,
        ]),
    ...unheld.map((filter) => ownerPasses(sql, [filter])),
  ];
};

const anyFilter = (sql: Sql, { anyOf }: RecordingPage) =>
  anyOf === null
    ? sql``
    : sql`and ${sql.or([
        ...(anyOf.sessionIds.length === 0
          ? []
          : [sql`r.session_id in ${sql.in(anyOf.sessionIds)}`]),
        ...anyOwner(sql, anyOf.personFilters),
        ...anyOf.pageFilters.map((each) => visited(sql, each)),
      ])}`;

const orderColumn = (sql: Sql, order: RecordingOrder) =>
  ({
    start_time: sql`m."startUs"`,
    duration: sql`m.duration`,
    inactive_seconds: sql`m."inactiveSeconds"`,
    active_seconds: sql`m."activeSeconds"`,
    console_error_count: sql`m."consoleErrorCount"`,
    click_count: sql`m."clickCount"`,
    keypress_count: sql`m."keypressCount"`,
    mouse_activity_count: sql`m."mouseActivityCount"`,
    activity_score: sql`m."activityScore"`,
    recording_ttl: sql`m."recordingTtl"`,
  })[order];

const cursorFilter = (sql: Sql, page: RecordingPage) => {
  if (page.after === null) {
    return sql``;
  }
  const column = orderColumn(sql, page.order);
  const value =
    page.order === "start_time"
      ? sql`${String(page.after.value)}::numeric`
      : sql`${page.after.value}::float8`;
  const position = sql`(${column}, m."sessionId" collate "C")`;
  const bound = sql`(${value}, ${page.after.sessionId}::text collate "C")`;
  return page.direction === "ASC"
    ? sql`where ${position} > ${bound}`
    : sql`where ${position} < ${bound}`;
};

const activityScore = (sql: Sql) => sql`
  case
    when s.den = 0 then case when s.num > 0 then 100 else 0 end
    else round(least(greatest(s.num / s.den * 100, 0), 100) * 100) / 100
  end::float8
`;

const matching = (
  sql: Sql,
  page: RecordingPage,
  kept: Statement.Fragment,
) => sql`
  r.project_id = ${page.projectId}
  and ${kept}
  and r.expires_at >= ${page.now}::timestamptz
  ${page.from === null ? sql`` : sql`and r.first_timestamp >= ${page.from}::timestamptz`}
  ${page.to === null ? sql`` : sql`and r.first_timestamp <= ${page.to}::timestamptz`}
  ${personFilter(sql, page)}
  ${ownerFilter(sql, page)}
  ${pageFilter(sql, page)}
  ${anyFilter(sql, page)}
  ${page.sessionIds.length === 0 ? sql`` : sql`and r.session_id in ${sql.in(page.sessionIds)}`}
`;

const durationOf = (sql: Sql) => sql`
  (floor(extract(epoch from r.last_timestamp))
    - floor(extract(epoch from r.first_timestamp)))::bigint
`;

const storedColumn = (sql: Sql, order: StoredOrder) =>
  ({
    start_time: sql`r.first_timestamp`,
    duration: durationOf(sql),
    recording_ttl: sql`r.expires_at`,
  })[order];

const storedKept = (sql: Sql, order: StoredOrder) =>
  ({
    start_time: notDeletedPerRow(sql),
    duration: notDeleted(sql),
    recording_ttl: notDeletedPerRow(sql),
  })[order];

const MAX_TTL_DAYS = 1_000_000;

const nowDate = (sql: Sql, page: RecordingPage) =>
  sql`(${page.now}::timestamptz at time zone 'UTC')::date`;

const storedKey = (
  sql: Sql,
  order: StoredOrder,
  page: RecordingPage,
  value: number,
) => {
  if (order === "duration") {
    return { column: durationOf(sql), bound: sql`${value}::float8` };
  }
  if (order === "start_time") {
    return Number.isSafeInteger(value)
      ? {
          column: sql`r.first_timestamp`,
          bound: sql`(to_timestamp(0) + ${value}::float8 * interval '1 microsecond')`,
        }
      : {
          column: sql`extract(epoch from r.first_timestamp) * 1000000`,
          bound: sql`${String(value)}::numeric`,
        };
  }
  return Number.isSafeInteger(value) && Math.abs(value) <= MAX_TTL_DAYS
    ? {
        column: sql`r.expires_at`,
        bound: sql`((${nowDate(sql, page)} + ${value}::int)::timestamp at time zone 'UTC')`,
      }
    : {
        column: sql`((r.expires_at at time zone 'UTC')::date - ${nowDate(sql, page)})`,
        bound: sql`${value}::float8`,
      };
};

const descending = (page: RecordingPage) => page.direction === "DESC";

const direction = (sql: Sql, page: RecordingPage) =>
  descending(page) ? sql`desc` : sql`asc`;

const storedCursor = (sql: Sql, page: RecordingPage, order: StoredOrder) => {
  if (page.after === null) {
    return sql``;
  }
  const key = storedKey(sql, order, page, page.after.value);
  const position = sql`(${key.column}, r.session_id collate "C")`;
  const bound = sql`(${key.bound}, ${page.after.sessionId}::text collate "C")`;
  return descending(page)
    ? sql`and ${position} < ${bound}`
    : sql`and ${position} > ${bound}`;
};

const pageOfRecordings = (
  sql: Sql,
  page: RecordingPage,
  order: StoredOrder,
) => sql`(
  select r.* from session_recordings r
  where ${matching(sql, page, storedKept(sql, order))} ${storedCursor(sql, page, order)}
  order by ${storedColumn(sql, order)} ${direction(sql, page)},
    r.session_id collate "C" ${direction(sql, page)}
  limit ${page.limit} offset ${page.offset}
)`;

const withBlockStats = (
  sql: Sql,
  page: RecordingPage,
  recordings: Statement.Fragment,
  where: Statement.Fragment,
) => sql`
  select m.*, ${orderColumn(sql, page.order)}::text as "orderValue"
  from (
    select s.*,
      greatest(s.duration - s."activeSeconds", 0)::float8
        as "inactiveSeconds",
      ${activityScore(sql)} as "activityScore"
    from (
      select base.*,
        base."activeSeconds" + base."clickCount" + base."keypressCount"
          + base."consoleErrorCount" as num,
        (base."mouseActivityCount" + base.duration
          + base."consoleErrorCount" + base."consoleLogCount"
          + base."consoleWarnCount")::float8 as den
      from (
        select ${recordingColumns(sql)},
          extract(epoch from r.first_timestamp) * 1000000 as "startUs",
          ${durationOf(sql)} as duration,
          (r.expires_at at time zone 'UTC')::date
            - (${page.now}::timestamptz at time zone 'UTC')::date
            as "recordingTtl",
          coalesce(b.active, 0) / 1000 as "activeSeconds",
          coalesce(b.clicks, 0) as "clickCount",
          coalesce(b.keypresses, 0) as "keypressCount",
          coalesce(b.mouse, 0) as "mouseActivityCount",
          coalesce(b.logs, 0) as "consoleLogCount",
          coalesce(b.warns, 0) as "consoleWarnCount",
          coalesce(b.errors, 0) as "consoleErrorCount"
        from ${recordings} r
        left join lateral (
          select sum(active_milliseconds)::float8 as active,
            sum(click_count)::int as clicks,
            sum(keypress_count)::int as keypresses,
            sum(mouse_activity_count)::int as mouse,
            sum(console_log_count)::int as logs,
            sum(console_warn_count)::int as warns,
            sum(console_error_count)::int as errors
          from session_recording_blocks b
          where b.project_id = r.project_id
            and b.session_id = r.session_id
        ) b on true
        ${where}
      ) base
    ) s
  ) m
`;

const ordered = (sql: Sql, page: RecordingPage) => sql`
  order by ${orderColumn(sql, page.order)} ${direction(sql, page)},
    m."sessionId" collate "C" ${direction(sql, page)}
`;

export const findPage = (sql: Sql) => (page: RecordingPage) =>
  SqlSchema.findAll({
    Request: Schema.Void,
    Result: ListedRow,
    execute: () =>
      isStoredOrder(page.order)
        ? sql`
          ${withBlockStats(sql, page, pageOfRecordings(sql, page, page.order), sql``)}
          ${ordered(sql, page)}
        `
        : sql`
          ${withBlockStats(sql, page, sql`session_recordings`, sql`where ${matching(sql, page, notDeleted(sql))}`)}
          ${cursorFilter(sql, page)}
          ${ordered(sql, page)}
          limit ${page.limit} offset ${page.offset}
        `,
  })().pipe(orUnreadablePattern);
