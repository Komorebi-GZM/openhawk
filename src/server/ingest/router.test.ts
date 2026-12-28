import { Buffer } from "node:buffer";
import { gzipSync } from "node:zlib";

import { expect, layer } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import type { Sent, TestResources } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { whenSleeping } from "../testing/clock.ts";
import { configDatabase } from "../testing/config-authority.ts";
import { throughFailover } from "../testing/token-isolate.ts";
import { EventSink, unavailableEventSink } from "./event-sink.ts";

const origin = "http://localhost:3001";

const call = (
  path: string,
  sent: Sent = {},
  resources: Partial<TestResources> = {},
) =>
  app.call(
    path,
    { ...sent, headers: { origin, ...sent.headers } },
    { ...configDatabase(path), ...resources },
  );

const recordingOn = (path: string) =>
  app.call(
    path,
    { headers: { origin } },
    configDatabase(path, { session_recording_opt_in: true }),
  );

const CAPTURE = JSON.stringify({
  event: "x",
  properties: { token: "phc_a", distinct_id: "u", $snapshot_data: [] },
});

const keysOf = (value: unknown): readonly string[] =>
  typeof value === "object" && value !== null ? Object.keys(value) : [];

layer(app.testApp)("ingest routes", (it) => {
  it.effect("leaves other paths to the app", () =>
    Effect.gen(function* test() {
      const answers = yield* Effect.all([
        call("/api/schema/"),
        call("/api/persons"),
      ]);
      for (const answer of answers) {
        expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
      }
      expect(answers.map((answer) => answer.status)).toEqual([200, 500]);
    }),
  );

  it.effect.each<readonly [string, string]>([
    ["/e/", "GET,POST,OPTIONS"],
    ["/flags/", "GET,POST,OPTIONS,HEAD"],
  ])(
    "answers a preflight on %s with 200, no body and no max-age",
    ([path, methods]) =>
      Effect.gen(function* test() {
        const answer = yield* call(path, {
          method: "OPTIONS",
          headers: { "access-control-request-headers": "content-type" },
        });
        expect(answer.status).toBe(200);
        expect(answer.text).toBe("");
        expect(answer.headers["access-control-allow-origin"]).toBe(origin);
        expect(answer.headers["access-control-allow-headers"]).toBe(
          "content-type",
        );
        expect(answer.headers["access-control-allow-methods"]).toBe(methods);
        expect(answer.headers["access-control-max-age"]).toBeUndefined();
      }),
  );

  it.effect.each(["/e/", "/e", "/i/v0/e/", "/batch/", "/s/"])(
    "acks a capture on %s with {status: Ok}",
    (path) =>
      Effect.gen(function* test() {
        const answer = yield* call(path, { method: "POST", body: CAPTURE });
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual({ status: "Ok" });
        expect(answer.headers["access-control-allow-origin"]).toBe(origin);
      }),
  );

  it.effect(
    'answers 400 "request missing data payload" for an empty body',
    () =>
      Effect.gen(function* test() {
        const answer = yield* call("/e/", { method: "POST", body: "" });
        expect(answer.status).toBe(400);
        expect(answer.text).toBe("request missing data payload");
      }),
  );

  it.effect("answers flags for the token in the body", () =>
    Effect.gen(function* test() {
      const answer = yield* call("/flags/?v=2", {
        method: "POST",
        body: JSON.stringify({ token: "phc_a", distinct_id: "u" }),
      });
      expect(answer.body).toMatchObject({
        flags: {},
        errorsWhileComputingFlags: false,
      });
    }),
  );

  it.effect("answers GET and HEAD on /flags without a body", () =>
    Effect.gen(function* test() {
      const answers = yield* Effect.forEach(
        (["GET", "HEAD"] as const).map((method) => ({
          path: "/flags/",
          method,
        })),
        ({ path, method }) =>
          Effect.map(call(path, { method }), (answer) => answer.status),
      );
      expect(answers).toEqual([200, 200]);
    }),
  );

  it.effect(
    "reads the token from posthog-js's compressed and form-encoded flags bodies",
    () =>
      Effect.gen(function* test() {
        const body = JSON.stringify({ token: "phc_a", distinct_id: "u" });
        const answers = yield* Effect.all([
          call("/flags/?v=2&compression=gzip-js", {
            method: "POST",
            body: gzipSync(body),
          }),
          call("/flags/?v=2", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              data: Buffer.from(body).toString("base64"),
              compression: "base64",
            }).toString(),
          }),
        ]);
        expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      }),
  );

  it.effect("answers flags for the body, whatever data the address holds", () =>
    Effect.gen(function* test() {
      const other = JSON.stringify({ token: "phc_b", $token: "" });
      for (const path of ["/flags/", "/decide/"]) {
        const answer = yield* call(
          `${path}?v=2&${new URLSearchParams({ data: other }).toString()}`,
          {
            method: "POST",
            body: JSON.stringify({ token: "phc_a", distinct_id: "u" }),
          },
        );
        expect(answer.status, path).toBe(200);
      }
    }),
  );

  it.effect("refuses flags without a token, or a body it can read", () =>
    Effect.gen(function* test() {
      const missing = yield* call("/flags/?v=2", {
        method: "POST",
        body: JSON.stringify({ distinct_id: "u" }),
      });
      expect(missing.status).toBe(401);
      expect(missing.body).toMatchObject({ code: "not_authenticated" });
      const garbled = yield* call("/flags/?v=2", {
        method: "POST",
        body: "not json",
      });
      expect(garbled.status).toBe(400);
      expect(garbled.text).toBe(
        "Failed to decode request: invalid JSON. Please check your request format and try again.",
      );
    }),
  );

  it.effect("refuses flags without a distinct_id in PostHog's words", () =>
    Effect.gen(function* test() {
      const answer = yield* call("/flags/?v=2", {
        method: "POST",
        body: JSON.stringify({ token: "phc_a" }),
      });
      expect(answer.status).toBe(400);
      expect(answer.text).toBe(
        "The distinct_id field is missing from the request. Please include a valid identifier.",
      );
    }),
  );

  it.effect.each<readonly [string, readonly string[]]>([
    ["/flags/?v=1", ["featureFlags", "featureFlagPayloads"]],
    ["/flags/?v=2", ["flags"]],
    ["/flags/?v=2&config=true", ["flags", "sessionRecording", "siteApps"]],
    ["/flags/", ["flags", "sessionRecording", "siteApps"]],
  ])("answers %s with the keys PostHog sends for it", ([path, keys]) =>
    Effect.gen(function* test() {
      const answer = yield* call(path, {
        method: "POST",
        body: JSON.stringify({ token: "phc_a", distinct_id: "u" }),
      });
      const sent = keysOf(answer.body);
      expect(sent).toEqual(expect.arrayContaining([...keys]));
      expect(sent.includes("flags")).toBe(!keys.includes("featureFlags"));
      expect(sent.includes("featureFlags")).toBe(keys.includes("featureFlags"));
      expect(sent.includes("siteApps")).toBe(keys.includes("siteApps"));
    }),
  );

  it.effect("serves the remote config OpenHawk ships", () =>
    Effect.gen(function* test() {
      const config = (yield* recordingOn("/array/phc_a/config")).body;
      expect(config).toMatchObject({
        siteApps: [],
        sessionRecording: { masking: null },
      });
      expect(config).not.toHaveProperty("sdkVersion");
      const keys = keysOf(config);
      expect(keys.slice(keys.indexOf("sessionRecording"))).toEqual([
        "sessionRecording",
        "siteApps",
        "supportedCompression",
        "surveys",
      ]);
      const script = (yield* recordingOn("/array/phc_a/config.js")).text;
      expect(script).not.toContain("sdkVersion");
      expect(script).toContain('"masking":null');
      expect(script.match(/siteApps/gu)).toEqual(["siteApps"]);
      expect(script).toContain("    siteApps: []");
    }),
  );

  it.effect(
    "serves the remote config, with the token escaped in config.js",
    () =>
      Effect.gen(function* test() {
        expect((yield* call("/array/phc_a/config")).body).toMatchObject({
          sessionRecording: false,
        });
        const json = yield* recordingOn("/array/phc_a/config");
        expect(json.body).toMatchObject({
          sessionRecording: { endpoint: "/s/" },
        });
        const script = yield* call("/array/phc_a'quote/config.js");
        expect(script.text).toContain(`_POSTHOG_REMOTE_CONFIG["phc_a'quote"]`);
      }),
  );

  it.effect.each(["/array/phc_a/config", "/array/phc_a/config.js"])(
    "prevents downstream caching of %s",
    (path) =>
      Effect.gen(function* test() {
        const withOrigin = yield* call(path);
        expect(withOrigin.headers["cache-control"]).toBe("no-store");
        expect(withOrigin.headers["vary"]).toBe("Origin, Referer");
        expect(withOrigin.headers["access-control-allow-origin"]).toBe(origin);
        const bare = yield* app.call(path, {}, configDatabase(path));
        expect(bare.headers["cache-control"]).toBe("no-store");
        expect(bare.headers["vary"]).toBe("Origin, Referer");
      }),
  );

  it.effect("never caches flags or capture answers", () =>
    Effect.gen(function* test() {
      const flags = yield* call("/flags/?v=2", {
        method: "POST",
        body: '{"token":"phc_a"}',
      });
      expect(flags.headers["cache-control"]).toBeUndefined();
      expect(flags.headers["vary"]).toBe("Origin");
      const capture = yield* call("/e/", { method: "POST", body: CAPTURE });
      expect(capture.headers["cache-control"]).toBeUndefined();
    }),
  );

  it.effect(
    'answers GET and HEAD without data on capture paths with 400 "request missing data payload"',
    () =>
      Effect.gen(function* test() {
        const answer = yield* call("/e/");
        expect(answer.status).toBe(400);
        expect(answer.text).toBe("request missing data payload");
        expect((yield* call("/e/", { method: "HEAD" })).status).toBe(400);
      }),
  );

  it.effect("refuses a form body without a data= field", () =>
    Effect.gen(function* test() {
      const answer = yield* call("/e/?compression=base64", {
        method: "POST",
        body: "compression=",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      expect(answer.status).toBe(400);
      expect(answer.text).toBe(
        "failed to decode request: expected form data in POST request payload",
      );
    }),
  );

  it.effect("answers 503 when storage fails, so the SDK retries", () =>
    Effect.gen(function* test() {
      const answering = yield* Effect.forkChild(
        call(
          "/e/",
          { method: "POST", body: CAPTURE },
          { database: app.unreachableDatabase },
        ),
      );
      yield* throughFailover;
      expect((yield* Fiber.join(answering)).status).toBe(503);
    }),
  );

  it.effect("answers 503 when no storage is configured", () =>
    Effect.gen(function* test() {
      const answer = yield* call(
        "/e/",
        { method: "POST", body: CAPTURE },
        { sink: unavailableEventSink },
      );
      expect(answer.status).toBe(503);
    }),
  );

  it.effect(
    "still refuses a malformed capture with no storage configured",
    () =>
      Effect.gen(function* test() {
        const answer = yield* call(
          "/e/",
          { method: "POST", body: JSON.stringify({ event: "x" }) },
          { sink: unavailableEventSink },
        );
        expect(answer.status).toBe(401);
      }),
  );

  it.effect("finishes writing a capture when the client goes away", () =>
    Effect.gen(function* test() {
      const written: number[] = [];
      const slowSink = EventSink.of({
        write: (events) =>
          Effect.sleep("50 millis").pipe(
            Effect.andThen(
              Effect.sync(() => {
                written.push(events.length);
              }),
            ),
          ),
      });
      const controller = new AbortController();
      const pending = yield* Effect.forkChild(
        app.serve(
          new Request(`${app.ORIGIN}/e/`, {
            method: "POST",
            body: CAPTURE,
            signal: controller.signal,
          }),
          { sink: slowSink },
        ),
      );
      yield* whenSleeping(1);
      controller.abort();
      yield* TestClock.adjust("50 millis");
      expect((yield* Fiber.join(pending)).status).toBe(200);
      expect(written).toEqual([1]);
    }),
  );
});
