import { createServer } from "node:http";

import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import { Config, Effect, Layer, Option } from "effect";
import { HttpServer } from "effect/http";
import { createServer as createViteServer } from "vite";

import { WebCryptoLayer } from "../src/server/lib/crypto.ts";
import { openhawkVite } from "../vite.config.ts";
import { D1State } from "./d1-binding.ts";
import { DevDatabase, devWorker } from "./dev-database.ts";
import { lakeStandIn } from "./lake-stand-in.ts";
import { d1Fold, postgresFold } from "./stand-in-fold.ts";

const viteServer = (
  lakeUrl: string,
  provider: Effect.Success<typeof DevDatabase>,
  state: string,
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = await createViteServer({
        ...openhawkVite({
          config: (loaded) => ({
            ...loaded,
            worker: {
              ...loaded.worker,
              entrypoint: new URL(
                provider === "d1" ? "worker-d1.ts" : "worker.ts",
                import.meta.url,
              ).pathname,
              ...devWorker(provider),
            },
          }),
          persistState: { path: state },
        }),
        configFile: false,
        define: {
          "import.meta.env.LAKE_STAND_IN_URL": JSON.stringify(lakeUrl),
        },
      });
      return server.listen();
    }),
    (server) => Effect.promise(() => server.close()),
  );

const serve = Effect.scoped(
  Effect.gen(function* () {
    const relay = yield* Config.option(Config.String("LAKE_STAND_IN_RELAY"));
    const provider = yield* DevDatabase;
    const state = yield* D1State;
    yield* HttpServer.addressFormattedWith((address) =>
      viteServer(
        Option.getOrElse(relay, () => address),
        provider,
        state,
      ),
    );
    return yield* Effect.never;
  }),
);

const standInServer = Layer.unwrap(
  Effect.map(Config.Int("LAKE_STAND_IN_PORT"), (port) =>
    NodeHttpServer.layer(createServer, { port, host: "127.0.0.1" }),
  ),
);

const standInFold = Layer.unwrap(
  Effect.map(DevDatabase, (provider) =>
    provider === "d1" ? d1Fold : postgresFold,
  ),
);

NodeRuntime.runMain(
  serve.pipe(
    Effect.provide(
      Layer.provideMerge(
        lakeStandIn,
        Layer.mergeAll(standInServer, standInFold, WebCryptoLayer),
      ),
    ),
  ),
);
