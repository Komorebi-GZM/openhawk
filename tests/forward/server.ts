import { createServer } from "node:http";

import {
  NodeHttpServer,
  NodeRuntime,
  NodeServices,
  NodeSocket,
  NodeSocketServer,
} from "@effect/platform-node";
import { Deferred, Effect, Layer, Redacted, Ref, Stdio, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Socket, SocketServer } from "effect/socket";

import { testDatabaseUrl } from "../../src/server/testing/test-database.ts";
import { LAKE_STAND_IN_PORT, OPENHAWK_PORT } from "../endpoints.ts";
import {
  FAKE_POSTHOG_URL,
  POSTGRES_RELAY_PORT,
  CONTROL_PORT,
} from "./endpoints.ts";

type Relay =
  | { readonly state: "Up"; readonly cut: Deferred.Deferred<void> }
  | { readonly state: "Stalled"; readonly resume: Deferred.Deferred<void> };

const pipe = (from: Socket.Socket, to: Socket.Socket) =>
  Effect.flatMap(to.writer, (writer) =>
    Stream.runForEach(Socket.toStream(from), (chunk) => writer.write(chunk)),
  );

const relayTo =
  (target: URL) => (client: Socket.Socket, cut: Deferred.Deferred<void>) =>
    Effect.gen(function* () {
      const upstream = yield* NodeSocket.makeNet({
        host: target.hostname,
        port: Number(target.port || "5432"),
      });
      yield* Effect.raceFirst(
        Effect.raceFirst(pipe(client, upstream), pipe(upstream, client)),
        Deferred.await(cut),
      );
    });

const relay = (target: URL) =>
  Effect.gen(function* () {
    const state = yield* Ref.make<Relay>({
      state: "Up",
      cut: yield* Deferred.make<void>(),
    });
    const server = yield* SocketServer.SocketServer;
    const whenUp: Effect.Effect<Deferred.Deferred<void>> = Effect.flatMap(
      Ref.get(state),
      (current) =>
        current.state === "Up"
          ? Effect.succeed(current.cut)
          : Deferred.await(current.resume).pipe(Effect.andThen(whenUp)),
    );
    const connection = (client: Socket.Socket) =>
      whenUp.pipe(
        Effect.flatMap((cut) => relayTo(target)(client, cut)),
        Effect.scoped,
        Effect.ignore,
      );
    const stallNow = Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.state === "Up") {
        yield* Ref.set(state, {
          state: "Stalled",
          resume: yield* Deferred.make<void>(),
        });
        yield* Deferred.complete(current.cut, Effect.void);
      }
      return HttpServerResponse.text("Stalled");
    });
    const resumeNow = Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.state === "Stalled") {
        yield* Ref.set(state, {
          state: "Up",
          cut: yield* Deferred.make<void>(),
        });
        yield* Deferred.complete(current.resume, Effect.void);
      }
      return HttpServerResponse.text("Up");
    });
    yield* Effect.forkScoped(server.run(connection));
    return [
      HttpRouter.route("POST", "/stall", stallNow),
      HttpRouter.route("POST", "/resume", resumeNow),
    ];
  });

const APP_PORT = /App port\s+http:\/\/127\.0\.0\.1:(?<port>\d+)/u;

const relayed = (database: URL) => {
  const url = new URL(database);
  url.hostname = "127.0.0.1";
  url.port = String(POSTGRES_RELAY_PORT);
  return url.href;
};

const serve = Effect.gen(function* () {
  const database = new URL(Redacted.value(yield* testDatabaseUrl));
  const logs = yield* Ref.make("");
  const appPort = yield* Ref.make("");
  const routes = HttpRouter.addAll([
    ...(yield* relay(database)),
    HttpRouter.route(
      "GET",
      "/logs",
      Effect.map(Ref.get(logs), HttpServerResponse.text),
    ),
    HttpRouter.route(
      "DELETE",
      "/logs",
      Ref.set(logs, "").pipe(Effect.as(HttpServerResponse.empty())),
    ),
    HttpRouter.route(
      "GET",
      "/app-port",
      Effect.map(Ref.get(appPort), HttpServerResponse.text),
    ),
    HttpRouter.route("GET", "/", Effect.succeed(HttpServerResponse.text("ok"))),
  ]);
  yield* Layer.launch(
    HttpRouter.serve(routes, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(createServer, {
          port: CONTROL_PORT,
          host: "127.0.0.1",
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdio = yield* Stdio.Stdio;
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
          DEV_DATABASE: "postgres",
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE:
            relayed(database),
          LAKE_STAND_IN_DATABASE: relayed(database),
          LAKE_STAND_IN_PORT: String(LAKE_STAND_IN_PORT),
          FORWARD_TO: FAKE_POSTHOG_URL,
        },
        extendEnv: true,
      },
    ),
  );
  yield* worker.all.pipe(
    Stream.tap((chunk) => {
      const text = new TextDecoder().decode(chunk);
      const port = APP_PORT.exec(text)?.groups?.["port"];
      return Ref.update(logs, (all) => all + text).pipe(
        Effect.andThen(
          port === undefined ? Effect.void : Ref.set(appPort, port),
        ),
      );
    }),
    Stream.run(stdio.stdout({ endOnDone: false })),
    Effect.forkScoped,
  );
  return yield* worker.exitCode;
});

NodeRuntime.runMain(
  serve.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeSocketServer.layer({
          port: POSTGRES_RELAY_PORT,
          host: "127.0.0.1",
        }),
      ),
    ),
  ),
);
