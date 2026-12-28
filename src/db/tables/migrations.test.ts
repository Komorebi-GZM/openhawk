import { DatabaseSync, constants } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import pgConfig from "../../../drizzle.config.ts";
import sqliteConfig from "../../../drizzle.sqlite.config.ts";

const generateInto = Effect.fn("generateInto")(function* generateInto(config: {
  readonly dialect: string;
  readonly schema?: string | string[] | undefined;
  readonly out?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(import.meta.dirname, "../../..");
  const out = path.join(root, config.out ?? "");
  const scratch = yield* fs.makeTempDirectoryScoped();
  const copy = path.join(scratch, "migrations");
  yield* fs.copy(out, copy);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "pnpm",
      [
        "exec",
        "drizzle-kit",
        "generate",
        `--dialect=${config.dialect}`,
        `--schema=${String(config.schema)}`,
        `--out=${copy}`,
      ],
      { cwd: root, stdout: "ignore", stderr: "inherit" },
    ),
  );
  return {
    code,
    before: (yield* fs.readDirectory(out)).toSorted(),
    after: (yield* fs.readDirectory(copy)).toSorted(),
  };
});

const rebuild = (table: string) => `
  CREATE TABLE \`__new_${table}\` (\`id\` integer PRIMARY KEY);
  --> statement-breakpoint
  DROP TABLE \`${table}\`;--> statement-breakpoint
  ALTER TABLE \`__new_${table}\` RENAME TO \`${table}\`;`;

const referredTables = (db: DatabaseSync) =>
  db
    .prepare(
      `select distinct lower(key."table") as name from sqlite_master child
        join pragma_foreign_key_list(child.name) key
        where child.type = 'table' and lower(key."table") <> lower(child.name)`,
    )
    .all()
    .map(({ name }) => name);

const referredTablesDroppedBy = (migrations: readonly string[]) => {
  const db = new DatabaseSync(":memory:");
  let dropped: string[] = [];
  db.setAuthorizer((action, table) => {
    if (action === constants.SQLITE_DROP_TABLE && table !== null) {
      dropped.push(table.toLowerCase());
    }
    return constants.SQLITE_OK;
  });
  return migrations
    .flatMap((migration) => migration.split("--> statement-breakpoint"))
    .flatMap((statements) => {
      const before = referredTables(db);
      dropped = [];
      db.exec(statements);
      const referred = new Set([...before, ...referredTables(db)]);
      return dropped.filter((table) => referred.has(table));
    });
};

const sqliteMigrations = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(
    import.meta.dirname,
    "../../..",
    sqliteConfig.out ?? "",
  );
  const names = (yield* fs.readDirectory(folder)).toSorted();
  return yield* Effect.forEach(names, (name) =>
    fs.readFileString(path.join(folder, name, "migration.sql")),
  );
});

describe("migrations", () => {
  layer(NodeServices.layer)((it) => {
    for (const config of [pgConfig, sqliteConfig]) {
      it.effect(
        `match the ${config.dialect} tables, so generating adds none`,
        () =>
          Effect.gen(function* test() {
            const { code, before, after } = yield* generateInto(config);
            expect(code).toBe(ChildProcessSpawner.ExitCode(0));
            expect(before.length).toBeGreaterThan(0);
            expect(after).toEqual(before);
          }).pipe(Effect.scoped),
        60_000,
      );
    }

    it.effect("never drop or rebuild a table that others refer to on D1", () =>
      Effect.gen(function* test() {
        const migrations = yield* sqliteMigrations;
        expect(referredTablesDroppedBy(migrations)).toEqual([]);
        expect(
          referredTablesDroppedBy([
            ...migrations,
            ...["projects", "groups", "dashboards"].map((table) =>
              rebuild(table),
            ),
          ]),
        ).toEqual(["projects", "dashboards"]);
        for (const hidden of [
          "-- a comment\nDROP TABLE projects",
          "/* a comment */ drop table if exists main.projects",
          "CREATE TABLE kept (id integer); DROP TABLE projects;",
        ]) {
          expect(referredTablesDroppedBy([...migrations, hidden])).toEqual([
            "projects",
          ]);
        }
      }),
    );
  });
});
