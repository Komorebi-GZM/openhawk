import { describe, expect, it } from "@effect/vitest";
import { Effect, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { send } from "./send.ts";

const recording = Effect.gen(function* () {
  const sent = yield* Ref.make<Readonly<Record<string, string>>>({});
  const client = HttpClient.make((request) =>
    Ref.set(sent, request.headers).pipe(
      Effect.as(HttpClientResponse.fromWeb(request, new Response("ok"))),
    ),
  );
  return { sent, client };
});

describe("send", () => {
  it.effect(
    "keeps the SDK's headers and trace context, and drops the Gateway's own and hop-by-hop ones",
    () =>
      Effect.gen(function* test() {
        const { sent, client } = yield* recording;
        const request = new Request("https://openhawk.test/flags/?v=2", {
          method: "POST",
          body: "{}",
          headers: {
            "content-type": "application/json",
            traceparent:
              "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
            b3: "80f198ee56343ba864fe8b2a57d3eff7-e457b5a2e4d86bd1-1",
            "x-everyapp-identity": "signed.identity.jwt",
            "X-EveryApp-Public": "1",
            "keep-alive": "timeout=5",
            "user-agent": "posthog-js",
          },
        });
        yield* send(request, "https://us.i.example.com", request.body).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(yield* Ref.get(sent)).toEqual({
          "content-type": "application/json",
          traceparent:
            "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
          b3: "80f198ee56343ba864fe8b2a57d3eff7-e457b5a2e4d86bd1-1",
          "user-agent": "posthog-js",
        });
      }),
  );
});
