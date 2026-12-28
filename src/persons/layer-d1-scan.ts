import { and, inArray, notInArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { unindexed, valuesOf } from "../db/d1.ts";
import type { ScanSteps } from "../db/d1.ts";
import {
  ilike,
  mayContain,
  plainPart,
  plainWord,
} from "../db/postgres-text.ts";
import { persons } from "../db/tables/sqlite/core.ts";
import { likeText } from "../server/api/person-filters.ts";
import { Timestamp } from "../server/api/row-schemas.ts";
import { mayPass, passingAll, propertyText } from "./layer-d1-filters.ts";
import {
  pickedFrom,
  PickedProperties,
  propertiesOf,
} from "./layer-d1-properties.ts";
import type { PersonFilter, PersonSearch } from "./persons.ts";

export const Candidate = Schema.Struct({
  id: Schema.String,
  createdAt: Timestamp,
  picked: PickedProperties,
  aliases: Schema.fromJsonString(Schema.Array(Schema.String)),
});
export type Candidate = typeof Candidate.Type;

export const inProject = (
  projectId: number,
  { named }: { readonly named: boolean },
) =>
  sql`${named ? unindexed(persons.projectId) : persons.projectId} = ${projectId}`;

interface Part {
  readonly where: SQL | undefined;
  readonly term: string | undefined;
  readonly named: boolean;
}

export const partsOf = (search: PersonSearch | undefined): readonly Part[] => {
  switch (search?.kind) {
    case "ids": {
      return [
        {
          where: inArray(persons.id, valuesOf(search.ids)),
          term: undefined,
          named: true,
        },
      ];
    }
    case "idsThenContaining": {
      const ids = valuesOf(search.ids);
      return [
        { where: inArray(persons.id, ids), term: undefined, named: true },
        { where: notInArray(persons.id, ids), term: search.term, named: false },
      ];
    }
    case "partial": {
      return [{ where: undefined, term: search.term, named: false }];
    }
    case undefined:
    default: {
      return [{ where: undefined, term: undefined, named: false }];
    }
  }
};

const SEARCHED = ["email", "Email", "name"];

export const scanOf = (projectId: number, filter: PersonFilter, part: Part) => {
  const filters =
    filter.email === undefined
      ? filter.properties
      : [{ key: "email", value: filter.email }, ...filter.properties];
  const passes = passingAll(filters);
  const everywhere = filter.search?.kind === "partial";
  const fragment = plainPart(part.term ?? "");
  const matches =
    part.term === undefined ? null : ilike(`%${likeText(part.term)}%`);
  const named = part.named || filter.distinctId !== undefined;
  const alias = mayContain(sql`d.distinct_id`, fragment);
  const aliasMatches = named
    ? sql`exists (select 1 from person_distinct_ids d
        where d.person_id = persons.id and ${alias})`
    : sql`persons.id in (select d.person_id from piece
        cross join person_distinct_ids d on d.person_id = piece.id
        where ${alias})`;
  const mayMatch = sql`((
      (instr(persons.properties, ${String.raw`\u`}) > 0
        or ${mayContain(sql`persons.properties`, plainWord(part.term ?? ""))})
      and exists (
        select 1 from json_each(persons.properties) e
        where e.key in ('email', 'Email', 'name') and e.type <> 'null'
          and (e.type <> 'text' or ${mayContain(sql`e.value`, fragment)})))
    ${
      everywhere
        ? sql`or ${mayContain(sql`persons.id`, fragment)} or ${aliasMatches}`
        : sql``
    })`;
  return {
    named,
    where: and(
      filter.distinctId === undefined
        ? undefined
        : sql`persons.id = (select person_id from person_distinct_ids
            where project_id = ${projectId}
              and distinct_id = ${filter.distinctId})`,
      part.where,
      mayPass(sql`persons.properties`, filters),
      matches === null ? undefined : mayMatch,
    ),
    columns: {
      id: persons.id,
      createdAt: persons.createdAt,
      picked: pickedFrom(sql`persons.properties`, [
        ...SEARCHED,
        ...filters.map(({ key }) => key),
      ]).as("picked"),
      aliases: (matches !== null && everywhere
        ? sql`(select json_group_array(d.distinct_id) from person_distinct_ids d
            where d.person_id = persons.id and ${alias})`
        : sql`'[]'`
      ).as("aliases"),
    },
    test: ({ id, picked, aliases: ids }: Candidate, steps: ScanSteps) => {
      const properties = propertiesOf(picked);
      const found =
        matches === null ||
        [
          ...SEARCHED.map((key) => propertyText(properties[key])),
          ...(everywhere ? [id, ...ids] : []),
        ].some((text) => text !== null && matches(text));
      return found ? passes(properties, steps) : Effect.succeed(false);
    },
  };
};
