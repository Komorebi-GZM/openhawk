import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path, Redacted, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { DevDatabase } from "../dev/dev-database.ts";
import { freshD1 } from "../dev/migrate-d1.ts";
import { testDatabaseUrl } from "../src/server/testing/test-database.ts";
import {
  LAKE_GATE_URL,
  LAKE_STAND_IN_PORT,
  OPENHAWK_PORT,
  WORKER_LOG,
} from "./endpoints.ts";
import { lakeGate } from "./lake-gate.ts";
import { gatedUrl, postgresGate } from "./postgres-gate.ts";

const D1_STATE = ".cloudflare/state-e2e-d1";

const serve = Effect.gen(function* () {
  const database = yield* testDatabaseUrl;
  const provider = yield* DevDatabase;
  const target = new URL(Redacted.value(database));
  yield* provider === "d1" ? freshD1(D1_STATE) : postgresGate(target);
  yield* lakeGate;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const log = yield* path.fromFileUrl(WORKER_LOG);
  yield* fs.makeDirectory(path.dirname(log), { recursive: true });
  const file = yield* fs.open(log, { flag: "w" });
  const worker = yield* spawner.spawn(
    ChildProcess.make(
      "pnpm",
      [
        "exec",
        "everyapp",
        "dev",
        "--skip-migrations",
        "--port",
        String(OPENHAWK_PORT),
      ],
      {
        env: {
          DEV_DATABASE: provider,
          DEV_D1_STATE: D1_STATE,
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE:
            gatedUrl(target).href,
          LAKE_STAND_IN_DATABASE: database,
          LAKE_STAND_IN_PORT: String(LAKE_STAND_IN_PORT),
          LAKE_STAND_IN_RELAY: LAKE_GATE_URL,
        },
        extendEnv: true,
        stdout: "pipe",
        stderr: "pipe",
      },
    ),
  );
  yield* worker.all.pipe(
    Stream.runForEach((chunk) =>
      Effect.andThen(
        Effect.sync(() => process.stdout.write(chunk)),
        file.write(chunk),
      ),
    ),
    Effect.forkScoped,
  );
  return yield* worker.exitCode;
});

NodeRuntime.runMain(
  serve.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
