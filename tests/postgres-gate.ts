import { createServer } from "node:http";

import {
  NodeHttpServer,
  NodeSocket,
  NodeSocketServer,
} from "@effect/platform-node";
import { Effect, Exit, Layer, Ref, Scope } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { Socket } from "effect/socket";

import { POSTGRES_GATE_CONTROL_PORT, POSTGRES_GATE_PORT } from "./endpoints.ts";

const POSTGRES_PORT = "5432";

type GateState =
  | { readonly state: "open"; readonly scope: Scope.Closeable }
  | { readonly state: "closed" };

const pump = (from: Socket.Socket, to: Socket.Socket) =>
  Effect.scoped(
    Effect.gen(function* () {
      const read = yield* from.reader;
      const write = yield* to.writer;
      return yield* Effect.forever(Effect.flatMap(read.pull, write.writeAll));
    }),
  );

const forwardTo =
  (target: URL, accepted: Ref.Ref<number>) => (client: Socket.Socket) =>
    Effect.gen(function* () {
      yield* Ref.update(accepted, (count) => count + 1);
      const upstream = yield* NodeSocket.makeNet({
        host: target.hostname,
        port: Number(target.port === "" ? POSTGRES_PORT : target.port),
      });
      return yield* Effect.raceFirst(
        pump(client, upstream),
        pump(upstream, client),
      );
    }).pipe(Effect.ignore);

const answered = (change: Effect.Effect<void, unknown>) =>
  Effect.as(Effect.orDie(change), HttpServerResponse.empty({ status: 204 }));

export const gatedUrl = (target: URL) => {
  const gated = new URL(target);
  gated.hostname = "127.0.0.1";
  gated.port = String(POSTGRES_GATE_PORT);
  return gated;
};

export const postgresGate = (target: URL) =>
  Effect.gen(function* () {
    const accepted = yield* Ref.make(0);
    const listen = Effect.gen(function* () {
      const scope = yield* Scope.make();
      const server = yield* NodeSocketServer.make({
        port: POSTGRES_GATE_PORT,
        host: "127.0.0.1",
      }).pipe(Scope.provide(scope));
      yield* Effect.forkIn(server.run(forwardTo(target, accepted)), scope);
      return scope;
    });
    const gateState = yield* Ref.make<GateState>({
      state: "open",
      scope: yield* listen,
    });
    const close = Effect.flatMap(
      Ref.getAndSet(gateState, { state: "closed" }),
      (previous) =>
        previous.state === "open"
          ? Scope.close(previous.scope, Exit.void)
          : Effect.void,
    );
    const open = Effect.flatMap(Ref.get(gateState), (current) =>
      current.state === "closed"
        ? Effect.flatMap(listen, (scope) =>
            Ref.set(gateState, { state: "open", scope }),
          )
        : Effect.void,
    );
    yield* Effect.addFinalizer(() => close);
    yield* Layer.build(
      HttpRouter.serve(
        Layer.mergeAll(
          HttpRouter.add("POST", "/down", answered(close)),
          HttpRouter.add("POST", "/up", answered(open)),
          HttpRouter.add(
            "GET",
            "/connections",
            Effect.map(Ref.get(accepted), (count) =>
              HttpServerResponse.text(String(count)),
            ),
          ),
        ),
        { disableLogger: true, disableListenLog: true },
      ).pipe(
        Layer.provide(
          NodeHttpServer.layer(createServer, {
            port: POSTGRES_GATE_CONTROL_PORT,
            host: "127.0.0.1",
          }),
        ),
      ),
    );
  });
