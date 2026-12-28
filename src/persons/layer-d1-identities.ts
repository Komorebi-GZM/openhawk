import { and, eq, sql } from "drizzle-orm";
import { Array, Effect, Option, Schema } from "effect";

import { scanPace, untilSettled, valuesOf } from "../db/d1.ts";
import type { D1, ScanPace } from "../db/d1.ts";
import { persons } from "../db/tables/sqlite/core.ts";
import { isUuid } from "../server/lib/ids.ts";
import {
  pickedFrom,
  PickedProperties,
  propertiesOf,
} from "./layer-d1-properties.ts";
import type { KeyEntry } from "./persons.ts";

export const identified = (idOrPk: string) =>
  isUuid(idOrPk)
    ? eq(persons.id, idOrPk.toLowerCase())
    : eq(persons.pk, Number(idOrPk));

const inMicros = (time: string): string => time.replace(/Z$/u, "000Z");

const Nullable = Schema.NullOr(Schema.String);

const EventPersonRow = Schema.Struct({
  distinctId: Schema.String,
  isIdentified: Schema.NullOr(Schema.BooleanFromBit),
  firstId: Nullable,
  picked: PickedProperties,
  retiredThrough: Nullable,
});

const KeyRow = Schema.Struct({
  distinctId: Schema.String,
  key: Nullable,
  generation: Schema.Finite,
  retiredThrough: Schema.fromJsonString(Schema.Array(Schema.String)),
  retiredKeys: Schema.fromJsonString(Schema.Array(Nullable)),
});

const AliasRow = Schema.Struct({
  distinctId: Schema.String,
  key: Nullable,
  isOverridden: Schema.BooleanFromBit,
  isLast: Schema.BooleanFromBit,
});

const entryOf = ({
  retiredThrough,
  retiredKeys,
  ...entry
}: typeof KeyRow.Type): KeyEntry => ({
  ...entry,
  retired:
    entry.generation === 0
      ? null
      : retiredThrough.map((through, index) => ({
          through: inMicros(through),
          key: retiredKeys[index] ?? null,
        })),
});

const ALIASES_PER_PIECE = 2000;

export const personKey = sql`case when p.root_generation = 0
  then 'd:' || p.root_distinct_id else p.id end`;

const keysOnce = (
  { db, rows }: Pick<D1["Service"], "db" | "rows">,
  {
    projectId,
    limit,
    pace,
  }: {
    projectId: number;
    limit: number;
    pace: ScanPace;
  },
) =>
  Effect.gen(function* () {
    const head = rows(
      Schema.Struct({ head: Schema.Finite }),
      db.all(sql`select coalesce(max(head), 0) as head
          from basin_identity_state where project_id = ${projectId}`),
    );
    yield* pace;
    const [before] = yield* head;
    const found = [
      ...(yield* rows(
        KeyRow,
        db.all(sql`
            select e.distinct_id as "distinctId", ${personKey} as key,
              e.profile_generation as generation,
              e.retired_through as "retiredThrough",
              e.retired_keys as "retiredKeys"
            from basin_erasure e
            left join person_distinct_ids d on d.project_id = e.project_id
              and d.distinct_id = e.distinct_id
            left join persons p on p.id = d.person_id
              and p.project_id = d.project_id
            where e.project_id = ${projectId} and e.profile_generation > 0
            limit ${limit}
          `),
      )),
    ];
    let after: string | undefined;
    let isDone = false;
    while (!isDone && found.length < limit) {
      const size = yield* pace;
      const piece: readonly (typeof AliasRow.Type)[] = yield* rows(
        AliasRow,
        db.all(sql`
            with piece as (
              select distinct_id, person_id from person_distinct_ids
              where project_id = ${projectId}
                ${after === undefined ? sql`` : sql`and distinct_id > ${after}`}
              order by distinct_id limit ${size})
            select d.distinct_id as "distinctId", ${personKey} as key,
              p.id is not null and ${personKey} is not 'd:' || d.distinct_id and not exists (
                select 1 from basin_erasure e where e.project_id = ${projectId}
                  and e.distinct_id = d.distinct_id and e.profile_generation > 0
              ) as "isOverridden",
              d.distinct_id is (select distinct_id from piece
                order by distinct_id limit 1 offset ${size - 1})
                as "isLast"
            from piece d
            left join persons p on p.id = d.person_id
              and p.project_id = ${projectId}
            where "isOverridden" or "isLast"
            order by d.distinct_id
          `),
      );
      for (const { isOverridden, isLast: _isLast, ...alias } of piece) {
        if (isOverridden) {
          found.push({
            ...alias,
            generation: 0,
            retiredThrough: [],
            retiredKeys: [],
          });
        }
      }
      after = piece.find(({ isLast }) => isLast)?.distinctId;
      isDone = after === undefined;
    }
    const [now] = yield* head;
    return now?.head === before?.head
      ? Option.some(found.slice(0, limit).map((row) => entryOf(row)))
      : Option.none();
  });

export const identities = ({ db, rows }: D1["Service"]) => ({
  eventKey: (projectId: number, idOrPk: string) =>
    Effect.map(
      rows(
        Schema.Struct({ key: Schema.String }),
        db
          .select({
            key: sql`case when persons.root_generation = 0
              then 'd:' || persons.root_distinct_id else persons.id end`.as(
              "key",
            ),
          })
          .from(persons)
          .where(
            and(
              eq(persons.projectId, projectId),
              identified(idOrPk),
              sql`exists (select 1 from person_distinct_ids d
                where d.person_id = persons.id
                  and d.project_id = persons.project_id)`,
            ),
          ),
      ),
      (found) => Option.map(Array.head(found), (row) => row.key),
    ),
  eventPeople: (projectId: number, distinctIds: readonly string[]) =>
    Effect.map(
      rows(
        EventPersonRow,
        db.all(sql`
          select i.value as "distinctId", p.is_identified as "isIdentified",
            (select first.distinct_id from person_distinct_ids first
              where first.person_id = p.id order by first.seq limit 1)
              as "firstId",
            ${pickedFrom(sql`coalesce(p.properties, '{}')`, ["email", "name", "username"])}
              as picked,
            r.profiles_through as "retiredThrough"
          from json_each(${JSON.stringify(distinctIds)}) i
          left join person_distinct_ids d on d.project_id = ${projectId}
            and d.distinct_id = i.value
          left join persons p on p.id = d.person_id
          left join basin_erasure r on r.project_id = ${projectId}
            and r.distinct_id = i.value and r.profile_generation > 0
        `),
      ),
      (found) =>
        found.map((row) => ({
          distinctId: row.distinctId,
          person:
            row.isIdentified === null
              ? null
              : {
                  properties: propertiesOf(row.picked),
                  distinct_ids: [row.firstId],
                  is_identified: row.isIdentified,
                },
          retiredThrough:
            row.retiredThrough === null ? null : inMicros(row.retiredThrough),
        })),
    ),
  generations: (projectId: number, distinctIds: readonly string[]) =>
    Effect.map(
      rows(
        Schema.Struct({ distinctId: Schema.String, generation: Schema.Finite }),
        db.all(sql`
          select distinct_id as "distinctId", profile_generation as generation
          from basin_erasure
          where project_id = ${projectId} and profile_generation > 0
            and distinct_id in ${valuesOf(distinctIds)}
        `),
      ),
      (found) => new Map(found.map((row) => [row.distinctId, row.generation])),
    ),
  keysOf: (projectId: number, ids: readonly string[]) =>
    Effect.map(
      rows(
        Schema.Struct({ id: Schema.String, key: Schema.String }),
        db.all(sql`
          select p.id as id, ${personKey} as key from persons p
          where p.project_id = ${projectId} and p.id in ${valuesOf(ids)}
        `),
      ),
      (found) => new Map(found.map((row) => [row.id, row.key])),
    ),
  keyEntries: (projectId: number, limit: number) =>
    Effect.flatMap(scanPace(ALIASES_PER_PIECE), (pace) =>
      untilSettled(keysOnce({ db, rows }, { projectId, limit, pace })),
    ),
});
