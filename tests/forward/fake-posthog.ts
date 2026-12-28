import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { Context, Deferred, Effect, Layer, Ref } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { FAKE_POSTHOG_PORT } from "./endpoints.ts";

export interface Received {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
}

export interface Answer {
  readonly status: number;
  readonly body: string;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly release: Deferred.Deferred<void> | undefined;
}

interface Fake {
  readonly arrived: Effect.Effect<number>;
  readonly received: Effect.Effect<readonly Received[]>;
  readonly answer: (answer: Answer) => Effect.Effect<void>;
}

export class FakePostHog extends Context.Service<FakePostHog, Fake>()(
  "openhawk/tests/FakePostHog",
) {}

export const answered = (
  status: number,
  body: string,
  contentType: string,
  headers: Readonly<Record<string, string>>,
): Answer => ({
  status,
  body,
  contentType,
  headers,
  release: undefined,
});

const READY = answered(200, '{"status":"Ok"}', "application/json", {});

export const fakePostHog = Layer.unwrap(
  Effect.gen(function* () {
    const arrived = yield* Ref.make(0);
    const received = yield* Ref.make<readonly Received[]>([]);
    const next = yield* Ref.make<Answer>(READY);
    const handle = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* Ref.update(arrived, (count) => count + 1);
      const answer = yield* Ref.get(next);
      const body = new Uint8Array(yield* request.arrayBuffer);
      yield* Ref.update(received, (all) => [
        ...all,
        {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body,
        },
      ]);
      if (answer.release !== undefined) {
        yield* Deferred.await(answer.release);
      }
      return HttpServerResponse.text(answer.body, {
        status: answer.status,
        contentType: answer.contentType,
        headers: answer.headers,
      });
    });
    return HttpRouter.serve(HttpRouter.add("*", "*", handle), {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(createServer, {
          port: FAKE_POSTHOG_PORT,
          host: "127.0.0.1",
        }),
      ),
      Layer.merge(
        Layer.succeed(FakePostHog, {
          arrived: Ref.get(arrived),
          received: Ref.get(received),
          answer: (answer) =>
            Ref.set(next, answer).pipe(
              Effect.andThen(Ref.set(received, [])),
              Effect.andThen(Ref.set(arrived, 0)),
            ),
        }),
      ),
    );
  }),
);
