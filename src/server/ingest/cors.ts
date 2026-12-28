import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";

const corsHeaders = (
  request: HttpServerRequest.HttpServerRequest,
): Record<string, string> => {
  const origin = request.headers["origin"];
  return origin === undefined
    ? { "access-control-allow-origin": "*" }
    : {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
        vary: "Origin",
      };
};

export const CAPTURE_METHODS = "GET,POST,OPTIONS";
export const FLAGS_METHODS = "GET,POST,OPTIONS,HEAD";

export const preflight = (
  request: HttpServerRequest.HttpServerRequest,
  methods: string,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 200,
    headers: {
      ...corsHeaders(request),
      "access-control-allow-methods": methods,
      "access-control-allow-headers":
        request.headers["access-control-request-headers"] ?? "*",
    },
  });

const mergeVary = (first: string | undefined, second: string): string => {
  const names = new Map<string, string>();
  for (const name of [first ?? "", second].join(",").split(",")) {
    const trimmed = name.trim();
    if (trimmed !== "" && !names.has(trimmed.toLowerCase())) {
      names.set(trimmed.toLowerCase(), trimmed);
    }
  }
  return [...names.values()].join(", ");
};

export const withCors =
  (request: HttpServerRequest.HttpServerRequest) =>
  (
    response: HttpServerResponse.HttpServerResponse,
  ): HttpServerResponse.HttpServerResponse => {
    const headers = corsHeaders(request);
    const vary = headers["vary"];
    return HttpServerResponse.setHeaders(response, {
      ...headers,
      ...(vary === undefined
        ? {}
        : { vary: mergeVary(response.headers["vary"], vary) }),
    });
  };
