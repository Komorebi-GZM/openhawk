import { Effect, Layer, Schema } from "effect";
import { Headers, HttpServerRequest } from "effect/http";
import { HttpApiError } from "effect/http-api";

import { bodyText } from "./body-text.ts";
import { JsonBody } from "./envelope.ts";
import { invalidInput } from "./errors.ts";

const unparsable = () => invalidInput("JSON parse error.");

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

export const readJson = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.flatMap(bodyText(request, unparsable), (text) =>
    Effect.mapError(decodeJson(text), unparsable),
  );

export const JsonBodyLive = Layer.succeed(JsonBody, (answer) =>
  Effect.gen(function* jsonBody() {
    const sent = yield* HttpServerRequest.HttpServerRequest;
    const request = sent.modify({
      headers: Headers.set(sent.headers, "content-type", "application/json"),
    });
    yield* readJson(request);
    return yield* answer.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.catch((error) =>
        Effect.fail(
          HttpApiError.HttpApiSchemaError.is(error) && error.kind === "Payload"
            ? invalidInput(error.cause.message)
            : error,
        ),
      ),
    );
  }),
);
