import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Data, Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { D1State } from "./d1-binding.ts";
import { DevDatabase } from "./dev-database.ts";
import { migrateD1 } from "./migrate-d1.ts";

class DevServerExited extends Data.TaggedError("DevServerExited")<{
  readonly code: number;
}> {}

const postgres = Effect.map(
  Config.Redacted("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"),
  (database) => ({ LAKE_STAND_IN_DATABASE: database }),
);

const develop = Effect.gen(function* () {
  const provider = yield* DevDatabase;
  const database = yield* provider === "d1"
    ? Effect.as(Effect.flatMap(D1State, migrateD1), {})
    : postgres;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "pnpm",
      [
        "exec",
        "everyapp",
        "dev",
        "--skip-migrations",
        ...process.argv.slice(2),
      ],
      {
        env: { ...database, LAKE_STAND_IN_PORT: "0" },
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  return yield* code === 0
    ? Effect.void
    : Effect.fail(new DevServerExited({ code }));
});

NodeRuntime.runMain(develop.pipe(Effect.provide(NodeServices.layer)));
