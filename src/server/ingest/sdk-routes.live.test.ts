import { describe, expect, layer } from "@effect/vitest";
import { Config, Effect, Layer, Option, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const origin = Effect.runSync(
  Config.option(
    Config.schema(
      Schema.String.check(Schema.isPattern(/^https?:\/\/[^/@]+\/*$/u)),
      "OPENHAWK_LIVE_URL",
    ).pipe(Config.map((url) => url.replace(/\/+$/u, ""))),
  ),
);

const TOKEN = "phc_access_probe_not_a_real_token";
const SDK_VERSION = "1.395.0";
const SERVER_ERROR = 500;
const SNIPPET = 60;

type Verdict = "ACCESS" | "GATEWAY" | "APP" | "UNKNOWN";

interface Probe {
  readonly expected: readonly Verdict[];
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: string;
}

const accessAnswered = (
  response: HttpClientResponse.HttpClientResponse,
  location: string,
  body: string,
) =>
  /cloudflareaccess\.com|\/cdn-cgi\/access\//iu.test(location) ||
  Object.keys(response.headers).some((name) => name.startsWith("cf-access-")) ||
  /cloudflare-access/iu.test(response.headers["www-authenticate"] ?? "") ||
  /cloudflare access/iu.test(body);

const gatewayAnswered = (host: string, location: string, body: string) =>
  body.includes('"error":"unauthenticated"') ||
  (/^https?:\/\//u.test(location) && !location.includes(`://${host}`));

const appAnswered = (response: HttpClientResponse.HttpClientResponse) =>
  response.status < SERVER_ERROR &&
  ("access-control-allow-origin" in response.headers ||
    /json|javascript/iu.test(response.headers["content-type"] ?? ""));

const verdictOf = (
  host: string,
  response: HttpClientResponse.HttpClientResponse,
  body: string,
): Verdict => {
  const location = response.headers["location"] ?? "";
  if (accessAnswered(response, location, body)) {
    return "ACCESS";
  }
  if (gatewayAnswered(host, location, body)) {
    return "GATEWAY";
  }
  return appAnswered(response) ? "APP" : "UNKNOWN";
};

const app = (method: Probe["method"], path: string, body?: string): Probe =>
  body === undefined
    ? { expected: ["APP"], method, path }
    : { expected: ["APP"], method, path, body };

const probes: readonly Probe[] = [
  ...[
    "/e",
    "/i/v0/e",
    "/i/v1/analytics/events",
    "/batch",
    "/s",
    "/capture",
    "/track",
    "/engage",
  ].flatMap((path) => [
    app("POST", path, "{}"),
    app("POST", `${path}/?ip=0&_=1&ver=${SDK_VERSION}`, "{}"),
  ]),
  ...["/flags", "/decide", "/flags/", "/decide/"].flatMap((path) => [
    app("GET", `${path}?v=2&token=${TOKEN}`),
    app(
      "POST",
      `${path}?v=2&config=true`,
      JSON.stringify({ token: TOKEN, distinct_id: "access-probe" }),
    ),
  ]),
  app("GET", `/array/${TOKEN}/config`),
  app("GET", `/array/${TOKEN}/config.js`),
  app("GET", "/static/array.js"),
  app("GET", `/static/recorder.js?v=${SDK_VERSION}`),
  app("GET", `/static/${SDK_VERSION}/recorder.js`),
  ...[
    "/api/surveys/",
    "/api/early_access_features/",
    "/api/web_experiments/",
    "/api/product_tours/",
    "/api/conversations/v1/widget/tickets",
    "/api/projects/@current/feature_flags/probe/remote_config",
  ].map((path) => app("GET", `${path}?token=${TOKEN}`)),
  { expected: ["ACCESS", "GATEWAY"], method: "GET", path: "/" },
  { expected: ["ACCESS", "GATEWAY"], method: "GET", path: "/project/1" },
];

const live = Layer.mergeAll(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
);

describe.runIf(Option.isSome(origin))("SDK routes on a live install", () => {
  layer(live, { concurrent: true, excludeTestServices: true })(
    "probes",
    (it) => {
      it.effect.each(probes)(
        "$method $path answers from $expected",
        ({ expected, method, path, body }) =>
          Effect.gen(function* probe() {
            const base = yield* Effect.fromOption(origin);
            const request = HttpClientRequest.make(method)(
              `${base}${path}`,
            ).pipe(
              HttpClientRequest.setHeaders({
                origin: "https://example.com",
                "user-agent": "openhawk-live-check/1",
              }),
            );
            const { response, text } = yield* Effect.gen(function* send() {
              const answer = yield* HttpClient.execute(
                body === undefined
                  ? request
                  : HttpClientRequest.bodyText(request, body, "text/plain"),
              );
              return { response: answer, text: yield* answer.text };
            }).pipe(Effect.timeout("20 seconds"));
            expect(
              expected,
              `${response.status} ${text.slice(0, SNIPPET).replaceAll(/\s+/gu, " ")}`,
            ).toContain(verdictOf(new URL(base).host, response, text));
          }),
        30_000,
      );
    },
  );
});
