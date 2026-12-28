import { NodeServices } from "@effect/platform-node";
import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import { Data, Effect, FileSystem, Layer, Path } from "effect";

import { adminLayer } from "../server/testing/admin-database.ts";
import * as basin from "./tables/pg/basin.ts";
import * as core from "./tables/pg/core.ts";
import * as dashboards from "./tables/pg/dashboards.ts";
import * as eventCounts from "./tables/pg/event-counts.ts";
import * as firstRun from "./tables/pg/first-run.ts";
import * as propertyTypes from "./tables/pg/property-types.ts";

const migrationsFolder = Effect.map(Path.Path, (path) =>
  path.join(import.meta.dirname, "../../drizzle/pg"),
);

const migrationTags = Effect.gen(function* migrationTags() {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory(yield* migrationsFolder)).toSorted();
});

const statementsOf = Effect.fn("statementsOf")(function* statementsOf(
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(
    path.join(yield* migrationsFolder, tag, "migration.sql"),
  );
  return text
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
});

const tableColumns = Object.fromEntries(
  [core, basin, dashboards, eventCounts, firstRun, propertyTypes]
    .flatMap((module) => Object.values<unknown>(module))
    .filter((table) => is(table, PgTable))
    .map((table) => {
      const config = getTableConfig(table);
      return [
        config.name,
        config.columns.map((column) => column.name).toSorted(),
      ];
    }),
);

class RolledBack extends Data.TaggedError("RolledBack")<{
  readonly columns: Record<string, string[]>;
  readonly runnableByPublic: readonly string[];
  readonly reservations: readonly unknown[];
}> {}

const migrateEmptyPublicSchema = Effect.gen(function* migrateEmpty() {
  const sql = yield* PgClient.PgClient;
  const tags = yield* migrationTags;
  const statements = (yield* Effect.forEach(tags, statementsOf)).flat();
  return yield* sql
    .withTransaction(
      Effect.gen(function* applyAll() {
        yield* sql.unsafe("alter schema public rename to public_before_test");
        yield* sql.unsafe("create schema public");
        for (const statement of statements) {
          yield* sql.unsafe(statement);
        }
        yield* sql`insert into projects (token, name) values ('phc_old', 'one')`;
        yield* sql`update projects set token = 'phc_new'`;
        yield* sql`set constraints all immediate`;
        const reservations = yield* sql`
          select released_by::int as project from retired_tokens
        `;
        const rows = yield* sql<{
          readonly table: string;
          readonly column: string;
        }>`
          select table_name as "table", column_name as "column"
          from information_schema.columns
          where table_schema = 'public'
            -- Drizzle models the parent, SQL supplies the two partitions.
            and table_name not in ('basin_receipts_0', 'basin_receipts_1')
          order by table_name, column_name
        `;
        const columns: Record<string, string[]> = {};
        for (const row of rows) {
          columns[row.table] = [...(columns[row.table] ?? []), row.column];
        }
        const runnable = yield* sql<{ readonly name: string }>`
          select p.oid::regprocedure::text as name from pg_proc p
          where p.pronamespace = 'public'::regnamespace
            and has_function_privilege('public', p.oid, 'EXECUTE')
          order by 1
        `;
        return yield* new RolledBack({
          columns,
          runnableByPublic: runnable.map((row) => row.name),
          reservations,
        });
      }),
    )
    .pipe(
      Effect.catchTag(
        "RolledBack",
        ({ columns, runnableByPublic, reservations }) =>
          Effect.succeed({ columns, runnableByPublic, reservations }),
      ),
    );
});

layer(Layer.mergeAll(adminLayer, NodeServices.layer), {
  excludeTestServices: true,
})("migrations", (it) => {
  it.effect(
    "apply in order to an empty database and build the schema's tables",
    () =>
      Effect.gen(function* test() {
        const { columns } = yield* migrateEmptyPublicSchema;
        expect(columns).toEqual(tableColumns);
        expect(Object.keys(columns).toSorted()).toEqual([
          "api_keys",
          "basin_cursor",
          "basin_erasure",
          "basin_fold_quarantine",
          "basin_fold_status",
          "basin_hidden_receipts",
          "basin_identity_builds",
          "basin_identity_candidates",
          "basin_identity_outbox",
          "basin_identity_pins",
          "basin_identity_state",
          "basin_lanes",
          "basin_receipt_window",
          "basin_receipts",
          "basin_retention",
          "dashboard_tiles",
          "dashboards",
          "error_issues",
          "error_tracking_releases",
          "error_tracking_symbol_sets",
          "event_counts",
          "event_deletions",
          "event_erasure_files",
          "event_erasure_run",
          "group_type_mappings",
          "group_type_reassignments",
          "groups",
          "insights",
          "person_distinct_ids",
          "persons",
          "project_arrivals",
          "projects",
          "property_types",
          "query_slots",
          "replay_erasures",
          "retired_tokens",
          "session_recording_blocks",
          "session_recordings",
        ]);
      }),
  );

  it.effect("keep the token that a project released", () =>
    Effect.gen(function* test() {
      const { reservations } = yield* migrateEmptyPublicSchema;
      expect(reservations).toEqual([{ project: 1 }]);
    }),
  );

  it.effect("install the triggers that guard tokens, people and erasure", () =>
    Effect.gen(function* test() {
      const sql = yield* PgClient.PgClient;
      const triggers = yield* sql`
        select t.tgname as name, t.tgrelid::regclass::text as "table",
          t.tgdeferrable as deferred
        from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where not t.tgisinternal and t.tgenabled = 'O'
          and c.relnamespace = 'public'::regnamespace
        order by t.tgname
      `;
      expect(triggers).toEqual([
        {
          name: "basin_erasure_identity",
          table: "basin_erasure",
          deferred: false,
        },
        {
          name: "person_distinct_ids_identity",
          table: "person_distinct_ids",
          deferred: false,
        },
        { name: "persons_identity", table: "persons", deferred: false },
        { name: "projects_token_commit", table: "projects", deferred: true },
        { name: "projects_token_digest", table: "projects", deferred: false },
        { name: "projects_token_reserve", table: "projects", deferred: false },
      ]);
    }),
  );

  it.effect("tie no erasure or retention fence to another table's rows", () =>
    Effect.gen(function* test() {
      const sql = yield* PgClient.PgClient;
      expect(
        yield* sql`
          select conname from pg_constraint where contype = 'f'
            and conrelid in ('basin_erasure'::regclass, 'basin_retention'::regclass)
        `,
      ).toEqual([]);
    }),
  );

  it.effect(
    "tell receipts apart by project, uuid, event, UTC day and slot",
    () =>
      Effect.gen(function* test() {
        const sql = yield* PgClient.PgClient;
        expect(
          yield* sql`
          select pg_get_constraintdef(c.oid) as key
          from pg_constraint c
          where c.conrelid = 'basin_receipts'::regclass and c.contype = 'p'
        `,
        ).toEqual([
          { key: "PRIMARY KEY (project_id, uuid, event, utc_day, slot)" },
        ]);
      }),
  );

  it.effect("leave no function in public that PUBLIC can run", () =>
    Effect.gen(function* test() {
      const { runnableByPublic } = yield* migrateEmptyPublicSchema;
      expect(runnableByPublic).toEqual([]);
    }),
  );
});
