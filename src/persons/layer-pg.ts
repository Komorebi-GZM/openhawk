import { Effect, Layer, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { json, orUnreadablePattern, Sql } from "../db/pg.ts";
import { likeText } from "../server/api/person-filters.ts";
import { isUuid } from "../server/lib/ids.ts";
import {
  aliasKeys,
  personKey,
  retiredJson,
} from "../server/storage/person-identity.ts";
import { filtered } from "./layer-pg-filters.ts";
import {
  EventPerson,
  IdentifierHit,
  KeyEntry,
  PersonRow,
  Persons,
} from "./persons.ts";
import type { PersonFilter, PersonPage, PersonSearch } from "./persons.ts";

const personColumns = (sql: Sql) => sql`
  p.id::text as id, p.pk::double precision as pk, p.properties,
  p.created_at as "createdAt",
  p.last_seen_at as "lastSeenAt", p.is_identified as "isIdentified",
  (select settings -> 'person_display_name_properties' from projects
    where projects.id = p.project_id) as "displayNameProperties",
  coalesce(
    array_agg(d.distinct_id order by d.seq)
      filter (where d.distinct_id is not null),
    '{}'
  ) as "distinctIds"
`;

const containing = (sql: Sql, term: string) => {
  const pattern = `%${likeText(term)}%`;
  return sql`(
    p.properties->>'email' ilike ${pattern}
    or p.properties->>'Email' ilike ${pattern}
    or p.properties->>'name' ilike ${pattern}
    or p.id::text ilike ${pattern}
    or exists (
      select 1 from person_distinct_ids x
      where x.person_id = p.id and x.distinct_id ilike ${pattern}))`;
};

const uuidsIn = (sql: Sql, ids: readonly string[]) =>
  ids.length === 0 ? sql`false` : sql`p.id::text in ${sql.in(ids)}`;

const searched = (sql: Sql, search: PersonSearch | undefined) => {
  if (search === undefined) {
    return sql``;
  }
  if (search.kind === "partial") {
    return sql`and ${containing(sql, search.term)}`;
  }
  if (search.kind === "ids") {
    return sql`and ${uuidsIn(sql, search.ids)}`;
  }
  const pattern = `%${likeText(search.term)}%`;
  return sql`and (${uuidsIn(sql, search.ids)}
    or p.properties->>'email' ilike ${pattern}
    or p.properties->>'Email' ilike ${pattern}
    or p.properties->>'name' ilike ${pattern})`;
};

const newestFirst = (sql: Sql, search: PersonSearch | undefined) => sql`
  ${
    search?.kind === "idsThenContaining"
      ? sql`${uuidsIn(sql, search.ids)} desc,`
      : sql``
  }
  p.created_at desc, p.id desc
`;

const listWhere = (
  sql: Sql,
  projectId: number,
  { distinctId, email, search, properties }: PersonFilter,
) => sql`
  p.project_id = ${projectId}
  ${
    distinctId === undefined
      ? sql``
      : sql`and p.id = (
          select person_id from person_distinct_ids
          where project_id = ${projectId} and distinct_id = ${distinctId})`
  }
  ${email === undefined ? sql`` : sql`and p.properties->>'email' = ${email}`}
  ${searched(sql, search)}
  ${filtered(sql, properties)}
`;

const DEEPEST_WALK = 5000;

const walksTheList = ({
  distinctId,
  email,
  search,
  properties,
  offset,
}: PersonPage) =>
  distinctId === undefined &&
  email === undefined &&
  search === undefined &&
  properties.length === 0 &&
  offset <= DEEPEST_WALK;

// https://www.postgresql.org/docs/18/queries-with.html#QUERIES-WITH-CTE-MATERIALIZATION
const pagePks = (sql: Sql, projectId: number, page: PersonPage) => sql`
  with matching as
    ${sql.literal(walksTheList(page) ? "not materialized" : "materialized")} (
      select p.pk, p.id, p.created_at from persons p
      where ${listWhere(sql, projectId, page)})
  select p.pk from matching p
  order by ${newestFirst(sql, page.search)}
  limit ${page.limit} offset ${page.offset}`;

const identified = (sql: Sql, idOrPk: string) =>
  isUuid(idOrPk) ? sql`p.id = ${idOrPk}::uuid` : sql`p.pk = ${idOrPk}::numeric`;

const listings = (sql: Sql) => ({
  page: (projectId: number, page: PersonPage) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: PersonRow,
      execute: () => sql`
        select ${personColumns(sql)}
        from persons p
        left join person_distinct_ids d on d.person_id = p.id
        where p.pk in (${pagePks(sql, projectId, page)})
        group by p.id
        order by ${newestFirst(sql, page.search)}
      `,
    })().pipe(orUnreadablePattern),
  count: (projectId: number, filter: PersonFilter) =>
    Effect.map(
      SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ count: Schema.Int }),
        execute: () => sql`
          select count(*)::integer as count from persons p
          where ${listWhere(sql, projectId, filter)}
        `,
      })().pipe(orUnreadablePattern),
      ({ count }) => count,
    ),
  get: (projectId: number, idOrPk: string) =>
    SqlSchema.findOneOption({
      Request: Schema.Void,
      Result: PersonRow,
      execute: () => sql`
        select ${personColumns(sql)}
        from persons p
        left join person_distinct_ids d on d.person_id = p.id
        where p.project_id = ${projectId} and ${identified(sql, idOrPk)}
        group by p.id
      `,
    })(),
  byDistinctIds: (projectId: number, distinctIds: readonly string[]) =>
    distinctIds.length === 0
      ? Effect.succeed([])
      : SqlSchema.findAll({
          Request: Schema.Array(Schema.String),
          Result: PersonRow,
          execute: (ids) => sql`
            select ${personColumns(sql)}
            from persons p
            left join person_distinct_ids d on d.person_id = p.id
            where p.project_id = ${projectId} and p.id in (
              select person_id from person_distinct_ids
              where project_id = ${projectId} and distinct_id in ${sql.in(ids)})
            group by p.id
          `,
        })(distinctIds),
  identifierHits: (projectId: number, term: string) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: IdentifierHit,
      execute: () => sql`
        select id::text as id, 'id' as field, 0 as rank from persons
        where ${isUuid(term)} and project_id = ${projectId} and id::text = ${term}
        union all
        select person_id::text, 'distinct_id', 1 from person_distinct_ids
        where project_id = ${projectId} and distinct_id = ${term}
        order by rank
      `,
    })(),
});

const personOf = (sql: Sql) => sql`(
  select jsonb_build_object(
    'is_identified', p.is_identified,
    'distinct_ids', jsonb_build_array(
      (select first.distinct_id from person_distinct_ids first
        where first.person_id = p.id order by first.seq limit 1)),
    'properties', coalesce((
      select jsonb_object_agg(key, value)
      from jsonb_each(p.properties)
      where key in ('email', 'name', 'username')), '{}'::jsonb))
  from person_distinct_ids d join persons p on p.id = d.person_id
  where d.project_id = e.project_id and d.distinct_id = e.distinct_id
)`;

const identities = (sql: Sql) => ({
  eventKey: (projectId: number, idOrPk: string) =>
    Effect.map(
      SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: Schema.Struct({ key: Schema.String }),
        execute: () => sql`
          select a.key from (${aliasKeys(sql, projectId)}) a
          where a.distinct_id = (
            select d.distinct_id from persons p
            join person_distinct_ids d on d.person_id=p.id and d.project_id=p.project_id
            where p.project_id=${projectId} and ${identified(sql, idOrPk)}
            limit 1)
        `,
      })(),
      Option.map(({ key }) => key),
    ),
  eventPeople: (projectId: number, distinctIds: readonly string[]) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: EventPerson,
      execute: () => sql`
        select i.distinct_id as "distinctId", ${personOf(sql)} as person,
          to_char(r.profiles_through at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "retiredThrough"
        from jsonb_array_elements_text(${JSON.stringify(distinctIds)}::jsonb) as i(distinct_id)
        cross join lateral (select ${projectId}::bigint as project_id, i.distinct_id) e
        left join basin_erasure r on r.project_id = e.project_id
          and r.distinct_id = e.distinct_id and r.profile_generation > 0
      `,
    })(),
  generations: (projectId: number, distinctIds: readonly string[]) =>
    distinctIds.length === 0
      ? Effect.succeed(new Map<string, number>())
      : Effect.map(
          SqlSchema.findAll({
            Request: Schema.Void,
            Result: Schema.Struct({
              distinctId: Schema.String,
              generation: Schema.Finite,
            }),
            execute: () => sql`
              select e.distinct_id as "distinctId",
                e.profile_generation as generation
              from jsonb_to_recordset(${json(distinctIds.map((id) => ({ distinct_id: id })))}::jsonb)
                as i(distinct_id text)
              join basin_erasure e
                on e.project_id = ${projectId} and e.distinct_id = i.distinct_id
              where e.profile_generation > 0
            `,
          })(),
          (rows) =>
            new Map(rows.map((row) => [row.distinctId, row.generation])),
        ),
  keysOf: (projectId: number, ids: readonly string[]) =>
    ids.length === 0
      ? Effect.succeed(new Map<string, string>())
      : Effect.map(
          SqlSchema.findAll({
            Request: Schema.Void,
            Result: Schema.Struct({ id: Schema.String, key: Schema.String }),
            execute: () => sql`
              select p.id::text as id, ${personKey(sql)} as key
              from persons p
              where p.project_id = ${projectId} and p.id in (
                select value::uuid
                from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) as i(value))
            `,
          })(),
          (rows) => new Map(rows.map(({ id, key }) => [id, key])),
        ),
  keyEntries: (projectId: number, limit: number) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: KeyEntry,
      execute: () => sql`
        select coalesce(a.distinct_id, e.distinct_id) as "distinctId",
          a.key as "key", coalesce(e.profile_generation, 0) as "generation",
          e.retired as "retired"
        from (${aliasKeys(sql, projectId)}) a
        full join (
          select e.distinct_id, e.profile_generation, ${retiredJson(sql)} as retired
          from basin_erasure e
          where e.project_id = ${projectId} and e.profile_generation > 0
        ) e on e.distinct_id = a.distinct_id
        where e.distinct_id is not null
          or a.key is distinct from 'd:' || a.distinct_id
        limit ${limit}
      `,
    })(),
});

export const PersonsPg = Layer.effect(
  Persons,
  Effect.map(Sql, (sql) =>
    Persons.of({ ...listings(sql), ...identities(sql) }),
  ),
);
