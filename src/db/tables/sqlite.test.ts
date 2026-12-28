import { NodeServices } from "@effect/platform-node";
import { describe, expect, layer } from "@effect/vitest";
import { and, desc, eq, getTableName, is, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import { Effect, Path, Predicate } from "effect";

import * as basin from "./sqlite/basin.ts";
import {
  groups,
  personDistinctIds,
  persons,
  projects,
  sessionRecordings,
} from "./sqlite/core.ts";
import * as core from "./sqlite/core.ts";
import * as dashboards from "./sqlite/dashboards.ts";
import * as eventCounts from "./sqlite/event-counts.ts";
import * as firstRun from "./sqlite/first-run.ts";
import * as propertyTypes from "./sqlite/property-types.ts";

const TABLES = [core, basin, dashboards, eventCounts, firstRun, propertyTypes]
  .flatMap((module) => Object.values<unknown>(module))
  .filter((table) => is(table, SQLiteTable));

const migrated = Effect.gen(function* migrated() {
  const path = yield* Path.Path;
  const db = drizzle(":memory:");
  migrate(db, {
    migrationsFolder: path.join(import.meta.dirname, "../../../drizzle/sqlite"),
  });
  return db;
});

const withProject = Effect.gen(function* withProject() {
  const db = yield* migrated;
  const project = db
    .insert(projects)
    .values({ token: "phc_twin", name: "Twin" })
    .returning()
    .get();
  return { db, project };
});

const at = (iso: string) => new Date(iso);

const LAST_MOMENT = at("2026-12-31T23:59:59.999Z");

const refusalOf = (write: () => unknown) =>
  Effect.flip(
    Effect.try({
      try: write,
      catch: (error) =>
        String(Predicate.hasProperty(error, "cause") ? error.cause : error),
    }),
  );

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("SQLite table twins", () => {
  layer(NodeServices.layer)((it) => {
    it.effect("migrations build every twin table", () =>
      Effect.gen(function* test() {
        const db = yield* migrated;
        const built = db
          .all<{ name: string }>(
            sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name`,
          )
          .map((row) => row.name);
        const twins = TABLES.map((table) => getTableName(table)).toSorted();
        expect(built).toEqual(twins);
      }),
    );

    it.effect("migrations build every twin column with its nullability", () =>
      Effect.gen(function* test() {
        const db = yield* migrated;
        for (const table of TABLES) {
          const name = getTableName(table);
          const columns = db.all<{
            name: string;
            type: string;
            notnull: number;
            pk: number;
          }>(
            sql`select name, type, "notnull", pk from pragma_table_xinfo(${name}) order by name`,
          );
          const keyColumns = columns.filter((column) => column.pk > 0).length;
          const built = columns.map((column) => ({
            name: column.name,
            notNull:
              column.notnull === 1 ||
              (keyColumns === 1 &&
                column.pk === 1 &&
                column.type.toLowerCase() === "integer"),
          }));
          const declared = getTableConfig(table)
            .columns.map((column) => ({
              name: column.name,
              notNull: column.notNull && column.generated === undefined,
            }))
            .toSorted((left, right) => left.name.localeCompare(right.name));
          expect({ name, columns: built }).toEqual({
            name,
            columns: declared,
          });
        }
      }),
    );

    it.effect(
      "fill ids and uuids in the database when a write omits them",
      () =>
        Effect.gen(function* test() {
          const { db, project } = yield* withProject;
          db.run(
            sql`insert into projects (token, name) values ('phc_native', 'Native')`,
          );
          db.run(
            sql`insert into error_issues (project_id, fingerprint, first_seen, last_seen) values (${project.id}, 'fp', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
          );
          const native = db.get<{ uuid: string }>(
            sql`select uuid from projects where token = 'phc_native'`,
          );
          const issue = db.get<{ id: string }>(
            sql`select id from error_issues`,
          );
          expect(native?.uuid).toMatch(uuidPattern);
          expect(issue?.id).toMatch(uuidPattern);
          expect(native?.uuid).not.toBe(project.uuid);
          const nullId = yield* refusalOf(() =>
            db.run(
              sql`insert into persons (id, pk, project_id, root_distinct_id, root_generation) values (null, 1, ${project.id}, 'd', 0)`,
            ),
          );
          expect(nullId).toMatch(/NOT NULL constraint failed: persons\.id/u);
        }),
    );

    it.effect("refuse a group type index outside 0 to 4", () =>
      Effect.gen(function* test() {
        const { db, project } = yield* withProject;
        for (const index of [-1, 1.5, 5]) {
          const refusal = yield* refusalOf(() =>
            db.run(
              sql`insert into group_type_mappings (project_id, group_type_index, group_type, created_at) values (${project.id}, ${index}, ${`type ${index}`}, '2026-12-20T00:00:00.000Z')`,
            ),
          );
          expect(refusal).toMatch(
            /CHECK constraint failed: group_type_mappings_index_check/u,
          );
        }
      }),
    );

    it.effect(
      "store time as UTC text with milliseconds and decode it to the same Date",
      () =>
        Effect.gen(function* test() {
          const before = Date.now();
          const { db, project } = yield* withProject;
          const after = Date.now();
          expect(project.createdAt).toBeInstanceOf(Date);
          expect(project.createdAt.getTime()).toBeGreaterThanOrEqual(before);
          expect(project.createdAt.getTime()).toBeLessThanOrEqual(after);
          const deletingAt = at("2026-12-20T08:09:10.123Z");
          db.update(projects)
            .set({ deletingAt })
            .where(eq(projects.id, project.id))
            .run();
          const stored = db.get<{ deleting_at: string }>(
            sql`select deleting_at from projects where id = ${project.id}`,
          );
          expect(stored?.deleting_at).toBe("2026-12-20T08:09:10.123Z");
          const [row] = db
            .select()
            .from(projects)
            .where(eq(projects.id, project.id))
            .all();
          expect(row?.deletingAt).toEqual(deletingAt);
          expect(row?.uuid).toMatch(uuidPattern);
        }),
    );

    it.effect("page a keyset on created_at in time order", () =>
      Effect.gen(function* test() {
        const { db, project } = yield* withProject;
        const created = [
          ["a", "2026-12-20T08:09:10.123Z"],
          ["b", "2026-12-20T08:09:10.124Z"],
          ["c", "2026-12-20T08:09:10.124Z"],
          ["d", "2026-12-20T08:09:09.999Z"],
          ["e", "2025-01-01T00:00:00.000Z"],
          ["f", "2026-12-20T08:09:11.000Z"],
          ["g", "2026-02-03T04:05:06.007Z"],
          ["h", "2026-12-20T08:09:10.000Z"],
        ] as const;
        db.insert(groups)
          .values(
            created.map(([groupKey, iso]) => ({
              projectId: project.id,
              groupTypeIndex: 0,
              groupKey,
              createdAt: at(iso),
            })),
          )
          .run();
        const expected = created
          .map(([groupKey, iso]) => ({ groupKey, time: Date.parse(iso) }))
          .toSorted((left, right) =>
            left.time === right.time
              ? right.groupKey.localeCompare(left.groupKey)
              : right.time - left.time,
          )
          .map((row) => row.groupKey);
        const pages: string[][] = [];
        let cursor: { readonly createdAt: Date; readonly key: string } | null =
          null;
        for (;;) {
          const page = db
            .select({ groupKey: groups.groupKey, createdAt: groups.createdAt })
            .from(groups)
            .where(
              and(
                eq(groups.projectId, project.id),
                cursor === null
                  ? undefined
                  : sql`(${groups.createdAt}, ${groups.groupKey}) < (${cursor.createdAt.toISOString()}, ${cursor.key})`,
              ),
            )
            .orderBy(desc(groups.createdAt), desc(groups.groupKey))
            .limit(2)
            .all();
          const last = page.at(-1);
          if (last === undefined) {
            break;
          }
          pages.push(page.map((row) => row.groupKey));
          cursor = { createdAt: last.createdAt, key: last.groupKey };
        }
        expect(pages.flat()).toEqual(expected);
      }),
    );

    it.effect(
      "expire a recording at UTC midnight of its first day plus its retention",
      () =>
        Effect.gen(function* test() {
          const { db, project } = yield* withProject;
          const rows = db
            .insert(sessionRecordings)
            .values(
              [45, 0, -1].map((retentionPeriodDays) => ({
                projectId: project.id,
                sessionId: `s${retentionPeriodDays}`,
                distinctId: "d1",
                firstTimestamp: LAST_MOMENT,
                lastTimestamp: LAST_MOMENT,
                firstReceivedAt: LAST_MOMENT,
                retentionPeriodDays,
              })),
            )
            .returning({ expiresAt: sessionRecordings.expiresAt })
            .all();
          expect(rows.map((row) => row.expiresAt)).toEqual(
            [45, 0, -1].map((days) => new Date(Date.UTC(2026, 11, 31 + days))),
          );
        }),
    );

    it.effect(
      "keep erasure fences as lists and refuse lists of different lengths",
      () =>
        Effect.gen(function* test() {
          const db = yield* migrated;
          const retiredThrough = [
            at("2026-12-01T00:00:00.001Z"),
            at("2026-12-02T00:00:00.002Z"),
          ];
          db.insert(basin.basinErasure)
            .values({
              projectId: 1,
              distinctId: "kept",
              profileGeneration: 2,
              retiredThrough,
              retiredKeys: ["k1", "k2"],
            })
            .run();
          const [row] = db.select().from(basin.basinErasure).all();
          expect(row?.retiredThrough).toEqual(retiredThrough);
          expect(row?.retiredKeys).toEqual(["k1", "k2"]);
          const refusal = yield* refusalOf(() =>
            db
              .insert(basin.basinErasure)
              .values({
                projectId: 1,
                distinctId: "torn",
                profileGeneration: 2,
                retiredThrough,
                retiredKeys: ["k1"],
              })
              .run(),
          );
          const notLists = yield* refusalOf(() =>
            db.run(
              sql`insert into basin_erasure (project_id, distinct_id, retired_through, retired_keys) values (1, 'objects', '{}', '{}')`,
            ),
          );
          expect(notLists).toMatch(
            /CHECK constraint failed: basin_erasure_retired/u,
          );
          expect(refusal).toMatch(
            /CHECK constraint failed: basin_erasure_retired/u,
          );
        }),
    );

    it.effect("decode a native person lookup through the table columns", () =>
      Effect.gen(function* test() {
        const { db, project } = yield* withProject;
        const createdAt = at("2026-12-20T08:09:10.123Z");
        db.insert(persons)
          .values({
            id: "0193f1a2-0000-7000-8000-000000000001",
            pk: 1,
            projectId: project.id,
            properties: { plan: "pro", seats: 3 },
            createdAt,
            isIdentified: true,
            rootDistinctId: "user-1",
            rootGeneration: 0,
          })
          .run();
        db.insert(personDistinctIds)
          .values({
            projectId: project.id,
            distinctId: "user-1",
            personId: "0193f1a2-0000-7000-8000-000000000001",
            seq: 1,
          })
          .run();
        const rows = db
          .select({
            id: sql`p.id`.mapWith(persons.id),
            properties: sql`p.properties`.mapWith(persons.properties),
            createdAt: sql`p.created_at`.mapWith(persons.createdAt),
            isIdentified: sql`p.is_identified`.mapWith(persons.isIdentified),
          })
          .from(sql`person_distinct_ids d join persons p on p.id = d.person_id`)
          .where(
            sql`d.project_id = ${project.id} and d.distinct_id = ${"user-1"}`,
          )
          .all();
        expect(rows).toEqual([
          {
            id: "0193f1a2-0000-7000-8000-000000000001",
            properties: { plan: "pro", seats: 3 },
            createdAt,
            isIdentified: true,
          },
        ]);
      }),
    );

    it.effect("the newest people are read in index order, without a sort", () =>
      Effect.gen(function* test() {
        const { db, project } = yield* withProject;
        const page = db
          .select({ id: persons.id })
          .from(persons)
          .where(eq(persons.projectId, project.id))
          .orderBy(desc(persons.createdAt), desc(persons.id));
        const plan = db.all<{ detail: string }>(
          sql`explain query plan ${page.getSQL()}`,
        );
        expect(plan.map(({ detail }) => detail)).toEqual([
          expect.stringContaining("persons_list_idx"),
        ]);
      }),
    );
  });
});
