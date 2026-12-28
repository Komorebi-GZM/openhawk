import { Effect, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import type { StoredSettings } from "./project-tokens.ts";
import { projectSettings } from "./project-tokens.ts";
import type { RequestHeaders } from "./recording-domains.ts";
import { configJson, remoteConfigScript } from "./remote-config.ts";

const CONFIG_CACHE_HEADERS = {
  "cache-control": "no-store",
  vary: "Origin, Referer",
};

const forProject = <Failure, Requirements>(
  answer: (
    token: string,
    settings: StoredSettings,
    headers: RequestHeaders,
  ) => Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    Failure,
    Requirements
  >,
) =>
  Effect.gen(function* projectRequest() {
    const { headers } = yield* HttpServerRequest.HttpServerRequest;
    const token = (yield* HttpRouter.params)["token"] ?? "";
    const settings = yield* projectSettings(token);
    return Option.isSome(settings)
      ? yield* answer(token, settings.value, headers)
      : HttpServerResponse.empty({ status: 404 });
  });

export const config = forProject((_token, settings, headers) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(configJson(settings, headers), {
      headers: CONFIG_CACHE_HEADERS,
    }),
  ),
);

export const configScript = forProject((token, settings, headers) =>
  Effect.succeed(
    HttpServerResponse.text(remoteConfigScript(token, settings, headers), {
      headers: CONFIG_CACHE_HEADERS,
      contentType: "application/javascript",
    }),
  ),
);
