import { NodeServices } from "@effect/platform-node";
import { describe, expect, expectTypeOf, it, layer } from "@effect/vitest";
import { Column, SQL, getTableName, is } from "drizzle-orm";
import type { Table } from "drizzle-orm";
import {
  IndexedColumn,
  PgTable,
  getTableConfig as pgTableConfig,
} from "drizzle-orm/pg-core";
import {
  SQLiteInteger,
  SQLiteTable,
  getTableConfig as sqliteTableConfig,
} from "drizzle-orm/sqlite-core";
import { Effect, FileSystem, Path } from "effect";

import { PROJECT_TABLES } from "../../purge/purge.ts";
import type * as pgBasin from "./pg/basin.ts";
import type * as pgCore from "./pg/core.ts";
import type * as pgDashboards from "./pg/dashboards.ts";
import type * as pgEventCounts from "./pg/event-counts.ts";
import type * as pgFirstRun from "./pg/first-run.ts";
import type * as pgPropertyTypes from "./pg/property-types.ts";
import type * as sqliteBasin from "./sqlite/basin.ts";
import type * as sqliteCore from "./sqlite/core.ts";
import type * as sqliteDashboards from "./sqlite/dashboards.ts";
import type * as sqliteEventCounts from "./sqlite/event-counts.ts";
import type * as sqliteFirstRun from "./sqlite/first-run.ts";
import type * as sqlitePropertyTypes from "./sqlite/property-types.ts";

type Rows<Module> = {
  readonly [
    Key in keyof Module as Module[Key] extends Table ? Key : never
  ]: Module[Key] extends { readonly $inferSelect: infer Row } ? Row : never;
};

const typedModules = [
  "basin.ts",
  "core.ts",
  "dashboards.ts",
  "event-counts.ts",
  "first-run.ts",
  "property-types.ts",
];

const assignedByTheSqliteFold = new Set([
  "persons.pk",
  "person_distinct_ids.seq",
]);

const countsPagesSavedInParts = new Set(["basin_lanes.parts"]);

const onlyOnPostgres = new Set(["persons_project_idx"]);

type TableConfig =
  | ReturnType<typeof pgTableConfig>
  | ReturnType<typeof sqliteTableConfig>;

const isRowId = (column: TableConfig["columns"][number]): boolean =>
  is(column, SQLiteInteger) && column.primary && !column.autoIncrement;

const columnNames = (entries: readonly unknown[]): string[] =>
  entries.flatMap((entry) => {
    if (is(entry, Column) || is(entry, IndexedColumn)) {
      return [entry.name];
    }
    if (is(entry, SQL)) {
      return columnNames(entry.queryChunks);
    }
    return [];
  });

const shape = (table: string, config: TableConfig) => ({
  columns: config.columns
    .filter(({ name }) => !countsPagesSavedInParts.has(`${table}.${name}`))
    .map((column) => ({
      name: column.name,
      notNull: column.notNull,
      defaulted:
        column.hasDefault &&
        !isRowId(column) &&
        !assignedByTheSqliteFold.has(`${table}.${column.name}`),
      generated: column.generated !== undefined,
      unique: column.isUnique,
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name)),
  primaryKeys: [
    ...config.primaryKeys.map((key) =>
      key.columns.map((column) => column.name),
    ),
    ...config.columns
      .filter((column) => column.primary)
      .map((column) => [column.name]),
  ],
  indexes: config.indexes
    .filter(({ config: index }) => !onlyOnPostgres.has(index.name ?? ""))
    .map(({ config: index }) => ({
      name: index.name ?? "",
      unique: index.unique,
      partial: index.where !== undefined,
      columns: columnNames(index.columns),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name)),
  foreignKeys: config.foreignKeys
    .map((key) => {
      const reference = key.reference();
      return {
        columns: reference.columns.map((column) => column.name),
        table: getTableName(reference.foreignTable),
        foreignColumns: reference.foreignColumns.map((column) => column.name),
        onDelete: key.onDelete ?? "no action",
      };
    })
    .toSorted((left, right) =>
      left.columns.join().localeCompare(right.columns.join()),
    ),
  checks: config.checks.map((check) => check.name).toSorted(),
});

const tablesIn = Effect.fn("tablesIn")(function* tablesIn(dialect: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(import.meta.dirname, dialect);
  const files = (yield* fs.readDirectory(directory))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .toSorted();
  const modules = yield* Effect.forEach(files, (file) =>
    Effect.promise(
      (): Promise<Record<string, unknown>> =>
        import(path.join(directory, file)),
    ),
  );
  const shapes: Record<string, ReturnType<typeof shape>> = {};
  for (const table of modules.flatMap((module) => Object.values(module))) {
    if (is(table, PgTable)) {
      shapes[getTableName(table)] = shape(
        getTableName(table),
        pgTableConfig(table),
      );
    } else if (is(table, SQLiteTable)) {
      shapes[getTableName(table)] = shape(
        getTableName(table),
        sqliteTableConfig(table),
      );
    }
  }
  return { files, shapes };
});

describe("table twins", () => {
  layer(NodeServices.layer)((effect) => {
    effect.effect(
      "define the same tables, columns, keys, indexes and checks on Postgres and SQLite",
      () =>
        Effect.gen(function* test() {
          const pg = yield* tablesIn("pg");
          const sqlite = yield* tablesIn("sqlite");
          expect(pg.files).toEqual(typedModules);
          expect(sqlite.files).toEqual([...typedModules, "time.ts"]);
          expect(sqlite.shapes).toEqual(pg.shapes);
        }),
    );

    effect.effect(
      "are emptied by a project's deletion, rows that refer to others first",
      () =>
        Effect.gen(function* test() {
          const { shapes } = yield* tablesIn("sqlite");
          const held = Object.entries(shapes).filter(
            ([, { columns, foreignKeys }]) =>
              foreignKeys.length > 0 ||
              columns.some(({ name }) => name === "project_id"),
          );
          expect(held.map(([table]) => table).toSorted()).toEqual(
            [...PROJECT_TABLES, "basin_retention"].toSorted(),
          );
          const order: readonly string[] = [...PROJECT_TABLES, "projects"];
          expect(
            held.flatMap(([table, { foreignKeys }]) =>
              foreignKeys
                .filter(
                  (key) => order.indexOf(key.table) < order.indexOf(table),
                )
                .map((key) => `${table} after ${key.table}`),
            ),
          ).toEqual([]);
        }),
    );
  });

  it("decode every row to the same TypeScript type", () => {
    expectTypeOf<Omit<Rows<typeof sqliteBasin>, "basinLanes">>().toEqualTypeOf<
      Omit<Rows<typeof pgBasin>, "basinLanes">
    >();
    expectTypeOf<
      Omit<Rows<typeof sqliteBasin>["basinLanes"], "parts">
    >().toEqualTypeOf<Rows<typeof pgBasin>["basinLanes"]>();
    expectTypeOf<Rows<typeof sqliteCore>>().toEqualTypeOf<
      Rows<typeof pgCore>
    >();
    expectTypeOf<Rows<typeof sqliteDashboards>>().toEqualTypeOf<
      Rows<typeof pgDashboards>
    >();
    expectTypeOf<Rows<typeof sqliteEventCounts>>().toEqualTypeOf<
      Rows<typeof pgEventCounts>
    >();
    expectTypeOf<Rows<typeof sqliteFirstRun>>().toEqualTypeOf<
      Rows<typeof pgFirstRun>
    >();
    expectTypeOf<Rows<typeof sqlitePropertyTypes>>().toEqualTypeOf<
      Rows<typeof pgPropertyTypes>
    >();
  });
});
