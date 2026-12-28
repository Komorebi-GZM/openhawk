import { Buffer } from "node:buffer";
import { gzipSync } from "node:zlib";

import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { configDatabase } from "../testing/config-authority.ts";
import type { IngestEvent } from "./envelope.ts";
import { EventSink } from "./event-sink.ts";

const capturing = () => {
  const written: IngestEvent[] = [];
  const sink = EventSink.of({
    write: (events) =>
      Effect.sync(() => {
        written.push(...events);
      }),
  });
  return { written, sink };
};

const send = (path: string, sent: Sent) => {
  const { written, sink } = capturing();
  return app.call(path, { method: "POST", ...sent }, { sink }).pipe(
    Effect.map((answer) => ({
      status: answer.status,
      text: answer.text,
      written,
    })),
  );
};

const PERSON = {
  token: "phc_a",
  distinct_id: "u",
  $set: { plan: "pro" },
  $set_once: { first_seen: "today" },
};

layer(app.testApp)("PostHog's v0 capture paths /track and /engage", (it) => {
  // posthog-foss e7c70865 rust/capture/src/v0_request.rs:77-94
  it.effect.each(["/engage/", "/engage", "/engage/?ip=1"])(
    "stores a nameless person update on %s as $identify with its $set and $set_once",
    (path) =>
      Effect.gen(function* test() {
        const answer = yield* send(path, { body: JSON.stringify(PERSON) });
        expect(answer.status).toBe(200);
        expect(answer.written).toHaveLength(1);
        expect(answer.written[0]).toMatchObject({
          token: "phc_a",
          event: "$identify",
          distinctId: "u",
          properties: {
            $set: { plan: "pro" },
            $set_once: { first_seen: "today" },
          },
        });
      }),
  );

  it.effect("reads /engage bodies sent as base64 form data or gzip", () =>
    Effect.gen(function* test() {
      const body = JSON.stringify(PERSON);
      const answers = yield* Effect.all([
        send("/engage/", {
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            data: Buffer.from(body).toString("base64"),
          }).toString(),
        }),
        send("/engage/?compression=gzip-js", { body: gzipSync(body) }),
      ]);
      for (const answer of answers) {
        expect(answer.status).toBe(200);
        expect(answer.written.map((event) => event.event)).toEqual([
          "$identify",
        ]);
        expect(answer.written[0]?.properties["$set"]).toEqual({ plan: "pro" });
      }
    }),
  );

  it.effect("keeps the name of a named event sent to /engage", () =>
    Effect.gen(function* test() {
      const answer = yield* send("/engage/", {
        body: JSON.stringify({ ...PERSON, event: "$set" }),
      });
      expect(answer.status).toBe(200);
      expect(answer.written.map((event) => event.event)).toEqual(["$set"]);
    }),
  );

  it.effect.each(["/track/", "/track"])(
    "stores events sent to %s like /e does",
    (path) =>
      Effect.gen(function* test() {
        const events = [
          { event: "a", distinct_id: "u", properties: { token: "phc_a" } },
          { event: "b", distinct_id: "u", properties: { token: "phc_a" } },
        ];
        const answer = yield* send(path, { body: JSON.stringify(events) });
        expect(answer.status).toBe(200);
        expect(answer.written.map((event) => event.event)).toEqual(["a", "b"]);
      }),
  );

  it.effect("refuses a nameless body on /track as PostHog does", () =>
    Effect.gen(function* test() {
      const answer = yield* send("/track/", { body: JSON.stringify(PERSON) });
      expect(answer.status).toBe(400);
      expect(answer.text).toBe(
        "failed to hydrate events from request: non-engage request missing event name attribute",
      );
      expect(answer.written).toEqual([]);
    }),
  );
});

const decide = (path: string, sent: Sent = {}) =>
  app.call(
    path,
    {
      method: "POST",
      body: JSON.stringify({ token: "phc_a", distinct_id: "u" }),
      ...sent,
    },
    configDatabase(path),
  );

const keysOf = (value: unknown): readonly string[] =>
  typeof value === "object" && value !== null ? Object.keys(value) : [];

layer(app.testApp)("/decide, PostHog's legacy alias of /flags", (it) => {
  // posthog-foss e7c70865 rust/feature-flags/src/api/endpoint.rs:160-208, 417-421
  it.effect.each<readonly [string, unknown]>([
    ["/decide/", []],
    ["/decide/?v=1", []],
    ["/decide/?v=2", {}],
    ["/decide/?v=3", {}],
  ])("answers %s with the decide envelope and remote config", ([path, flags]) =>
    Effect.gen(function* test() {
      const answer = yield* decide(path);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({
        featureFlags: flags,
        siteApps: [],
      });
      expect(keysOf(answer.body)).toContain("sessionRecording");
      expect(keysOf(answer.body)).not.toContain("flags");
      expect(keysOf(answer.body).includes("featureFlagPayloads")).toBe(
        path.endsWith("v=3"),
      );
    }),
  );

  it.effect("answers /decide/?v=4 in the /flags v2 shape", () =>
    Effect.gen(function* test() {
      const answer = yield* decide("/decide?v=4");
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({
        flags: {},
        errorsWhileComputingFlags: false,
        siteApps: [],
      });
      expect(keysOf(answer.body)).not.toContain("featureFlags");
    }),
  );

  it.effect("leaves the remote config out when the request turns it off", () =>
    Effect.gen(function* test() {
      const answer = yield* decide("/decide/?v=2&config=false");
      expect(answer.body).toMatchObject({ featureFlags: {} });
      expect(keysOf(answer.body)).not.toContain("siteApps");
    }),
  );

  it.effect("answers GET on /decide as GET on /flags", () =>
    Effect.gen(function* test() {
      const [viaDecide, viaFlags] = yield* Effect.all([
        app.call("/decide/", { method: "GET" }, configDatabase("/decide/")),
        app.call("/flags/", { method: "GET" }, configDatabase("/flags/")),
      ]);
      expect(viaDecide.status).toBe(200);
      expect(keysOf(viaDecide.body)).toEqual(keysOf(viaFlags.body));
    }),
  );

  it.effect("refuses /decide without a token like /flags", () =>
    Effect.gen(function* test() {
      const answer = yield* decide("/decide/?v=2", {
        body: JSON.stringify({ distinct_id: "u" }),
      });
      expect(answer.status).toBe(401);
    }),
  );
});
