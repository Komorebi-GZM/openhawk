import { createServer } from "node:http";

import {
  NodeHttpServer,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { freshD1 } from "../../dev/migrate-d1.ts";
import { LAKE_STAND_IN_PORT, OPENHAWK_PORT } from "../endpoints.ts";
import { accessStandIn } from "./access-stand-in.ts";
import { ACCESS_STAND_IN_PORT } from "./endpoints.ts";

const D1_STATE = ".cloudflare/state-standalone-d1";

const serve = Effect.gen(function* () {
  yield* freshD1(D1_STATE);
  yield* Layer.launch(
    HttpRouter.serve(yield* accessStandIn, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(createServer, {
          port: ACCESS_STAND_IN_PORT,
          host: "127.0.0.1",
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.exitCode(
    ChildProcess.make("node", ["tests/standalone/vite.ts"], {
      env: {
        PORT: String(OPENHAWK_PORT),
        DEV_D1_STATE: D1_STATE,
        LAKE_STAND_IN_PORT: String(LAKE_STAND_IN_PORT),
      },
      extendEnv: true,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
});

NodeRuntime.runMain(
  serve.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
