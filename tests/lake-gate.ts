import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { Deferred, Effect, Layer, Option, Ref } from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { LAKE_GATE_PORT, LAKE_STAND_IN_URL } from "./endpoints.ts";

type Verdict = "release" | "fail";

type GateState =
  | { readonly state: "open" }
  | { readonly state: "armed" }
  | {
      readonly state: "holding";
      readonly verdict: Deferred.Deferred<Verdict>;
    };

const done = HttpServerResponse.empty({ status: 204 });

const forward = (request: HttpServerRequest.HttpServerRequest, body: string) =>
  Effect.gen(function* () {
    const url = new URL(request.url, LAKE_STAND_IN_URL);
    const target = new URL(`${url.pathname}${url.search}`, LAKE_STAND_IN_URL);
    const answer = yield* HttpClient.execute(
      request.method === "GET"
        ? HttpClientRequest.get(target)
        : HttpClientRequest.post(target).pipe(
            HttpClientRequest.setBody(
              HttpBody.text(
                body,
                request.headers["content-type"] ?? "application/json",
              ),
            ),
          ),
    );
    return HttpServerResponse.text(yield* answer.text, {
      status: answer.status,
      contentType: answer.headers["content-type"] ?? "application/json",
    });
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie);

export const lakeGate = Effect.gen(function* () {
  const gate = yield* Ref.make<GateState>({ state: "open" });
  const take = Effect.flatMap(Deferred.make<Verdict>(), (verdict) =>
    Ref.modify(
      gate,
      (current): [Option.Option<Deferred.Deferred<Verdict>>, GateState] =>
        current.state === "armed"
          ? [Option.some(verdict), { state: "holding", verdict }]
          : [Option.none(), current],
    ),
  );
  const proxy = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* Effect.orDie(request.text);
    const path = new URL(request.url, LAKE_STAND_IN_URL).pathname;
    if (request.method === "POST" && path === "/query") {
      const held = yield* take;
      if (
        Option.isSome(held) &&
        (yield* Deferred.await(held.value).pipe(
          Effect.onInterrupt(() =>
            Ref.update(gate, (current): GateState =>
              current.state === "holding" && current.verdict === held.value
                ? { state: "open" }
                : current,
            ),
          ),
        )) === "fail"
      ) {
        return HttpServerResponse.text(
          JSON.stringify({ error: "the lake gate failed this query" }),
          { status: 500, contentType: "application/json" },
        );
      }
    }
    return yield* forward(request, body);
  });
  const decide = (verdict: Verdict) =>
    Effect.gen(function* () {
      const current = yield* Ref.getAndSet(gate, { state: "open" });
      if (current.state === "holding") {
        yield* Deferred.succeed(current.verdict, verdict);
      }
      return done;
    });
  yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(
        HttpRouter.add(
          "POST",
          "/gate/hold",
          Effect.map(
            Ref.modify(gate, (current): [boolean, GateState] =>
              current.state === "open"
                ? [true, { state: "armed" }]
                : [false, current],
            ),
            (armed) =>
              armed ? done : HttpServerResponse.empty({ status: 409 }),
          ),
        ),
        HttpRouter.add(
          "GET",
          "/gate/held",
          Effect.map(Ref.get(gate), (current) =>
            HttpServerResponse.text(current.state === "holding" ? "1" : "0"),
          ),
        ),
        HttpRouter.add("POST", "/gate/release", decide("release")),
        HttpRouter.add("POST", "/gate/fail", decide("fail")),
        HttpRouter.add("*", "*", proxy),
      ),
      { disableLogger: true, disableListenLog: true },
    ).pipe(
      Layer.provide(
        NodeHttpServer.layer(createServer, {
          port: LAKE_GATE_PORT,
          host: "127.0.0.1",
        }),
      ),
    ),
  );
});
