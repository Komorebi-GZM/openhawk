import { Data, Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { devWorker } from "./dev-database.ts";

class D1MigrationsFailed extends Data.TaggedError("D1MigrationsFailed")<{
  readonly code: number;
}> {}

export const migrateD1 = Effect.fn("migrateD1")(function* (state: string) {
  const path = yield* Path.Path;
  const { id = "" } = devWorker("d1").env.DB;
  const migrations = path.resolve("drizzle/sqlite");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "pnpm",
      [
        "exec",
        "cf",
        "d1",
        "migrations",
        "apply",
        id,
        "--local",
        "--persist-to",
        state,
        "--dir",
        migrations,
        "--pattern",
        path.join(migrations, "*/migration.sql"),
      ],
      { stdout: "inherit", stderr: "inherit" },
    ),
  );
  return yield* code === 0
    ? Effect.void
    : Effect.fail(new D1MigrationsFailed({ code }));
});

export const freshD1 = Effect.fn("freshD1")(function* (state: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(state, { recursive: true, force: true });
  yield* migrateD1(state);
});
