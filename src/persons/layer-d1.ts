import { and, eq, inArray, sql } from "drizzle-orm";
import { Array, Effect, Layer, Option, Schema } from "effect";

import { D1, scanPace, scanSteps, untilSettled, valuesOf } from "../db/d1.ts";
import type { ScanSteps } from "../db/d1.ts";
import { persons } from "../db/tables/sqlite/core.ts";
import { readablePatterns } from "./layer-d1-filters.ts";
import { identities, identified } from "./layer-d1-identities.ts";
import {
  COUNTED_PER_PIECE,
  isEveryone,
  newestFirst,
  PEOPLE_PER_PIECE,
  pieces,
} from "./layer-d1-pieces.ts";
import { Candidate, inProject, partsOf, scanOf } from "./layer-d1-scan.ts";
import { IdentifierHit, PersonRow, Persons } from "./persons.ts";
import type { PersonFilter, PersonPage } from "./persons.ts";

const record = {
  id: persons.id,
  pk: persons.pk,
  displayNameProperties: sql`(
    select settings -> '$.person_display_name_properties' from projects
    where projects.id = persons.project_id)`
    .mapWith(persons.properties)
    .as("display_name_properties"),
  properties: persons.properties,
  createdAt: persons.createdAt,
  lastSeenAt: persons.lastSeenAt,
  isIdentified: persons.isIdentified,
  distinctIds: sql`(
    select json_group_array(d.distinct_id order by d.seq)
    from person_distinct_ids d where d.person_id = persons.id)`
    .mapWith(persons.properties)
    .as("distinct_ids"),
};

const listings = (database: D1["Service"]) => {
  const { db, rows } = database;
  const { matching, everyone } = pieces(database);
  const inOrder = (projectId: number, page: PersonPage) =>
    rows(
      PersonRow,
      db
        .select(record)
        .from(persons)
        .where(
          and(
            ...partsOf(page.search).flatMap((part) => {
              const scan = scanOf(projectId, page, part);
              return [inProject(projectId, scan), scan.where];
            }),
          ),
        )
        .orderBy(...newestFirst)
        .limit(page.limit)
        .offset(page.offset),
    );
  const stillMatching = (
    projectId: number,
    page: PersonPage,
    ids: readonly string[],
    testing: ScanSteps,
  ) =>
    Effect.gen(function* () {
      const found = new Map<string, PersonRow>();
      for (const part of partsOf(page.search)) {
        const scan = scanOf(projectId, page, { ...part, named: true });
        const matched = yield* rows(
          Schema.Struct({ ...PersonRow.fields, ...Candidate.fields }),
          db
            .select({ ...record, ...scan.columns })
            .from(persons)
            .where(
              and(
                inProject(projectId, scan),
                scan.where,
                inArray(persons.id, valuesOf(ids)),
              ),
            ),
        );
        for (const { picked, aliases, ...row } of matched) {
          if (yield* scan.test({ ...row, picked, aliases }, testing)) {
            found.set(row.id, row);
          }
        }
      }
      return ids.flatMap((id) => found.get(id) ?? []);
    });
  const settledPage = (projectId: number, page: PersonPage) =>
    Effect.gen(function* () {
      const wanted = page.offset + page.limit;
      const pace = yield* scanPace(PEOPLE_PER_PIECE);
      const testing = yield* scanSteps(database);
      return yield* untilSettled(
        Effect.gen(function* () {
          const ids = (yield* matching(projectId, page, {
            wanted,
            pace,
            testing,
          })).slice(page.offset, wanted);
          const found = yield* stillMatching(projectId, page, ids, testing);
          return found.length < ids.length ? Option.none() : Option.some(found);
        }),
      );
    });
  return {
    page: (projectId: number, page: PersonPage) =>
      page.properties.length === 0 &&
      page.email === undefined &&
      (page.search === undefined || page.search.kind === "ids")
        ? inOrder(projectId, page)
        : Effect.andThen(
            readablePatterns(page.properties),
            settledPage(projectId, page),
          ),
    count: (projectId: number, filter: PersonFilter) =>
      Effect.gen(function* () {
        yield* readablePatterns(filter.properties);
        if (isEveryone(filter)) {
          return yield* everyone(projectId, yield* scanPace(COUNTED_PER_PIECE));
        }
        const pace = yield* scanPace(PEOPLE_PER_PIECE);
        const testing = yield* scanSteps(database);
        const wanted = Number.POSITIVE_INFINITY;
        const ids = yield* matching(projectId, filter, {
          wanted,
          pace,
          testing,
        });
        return ids.length;
      }),
    get: (projectId: number, idOrPk: string) =>
      Effect.map(
        rows(
          PersonRow,
          db
            .select(record)
            .from(persons)
            .where(and(eq(persons.projectId, projectId), identified(idOrPk))),
        ),
        Array.head,
      ),
    byDistinctIds: (projectId: number, distinctIds: readonly string[]) =>
      rows(
        PersonRow,
        db
          .select(record)
          .from(persons)
          .where(
            and(
              inProject(projectId, { named: true }),
              sql`persons.id in (select person_id from person_distinct_ids
                where project_id = ${projectId}
                  and distinct_id in ${valuesOf(distinctIds)})`,
            ),
          ),
      ),
    identifierHits: (projectId: number, term: string) =>
      rows(
        IdentifierHit,
        db.all(sql`
          select id, 'id' as field, 0 as rank from persons
          where project_id = ${projectId} and id = ${term}
          union all
          select person_id, 'distinct_id', 1 from person_distinct_ids
          where project_id = ${projectId} and distinct_id = ${term}
          order by rank
        `),
      ),
  };
};

export const PersonsD1 = Layer.effect(
  Persons,
  Effect.map(D1, (database) =>
    Persons.of({ ...listings(database), ...identities(database) }),
  ),
);
