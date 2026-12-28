import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import * as app from "../testing/app.ts";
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

const send = (path: string, payload: unknown) => {
  const { written, sink } = capturing();
  return app
    .call(path, { method: "POST", body: JSON.stringify(payload) }, { sink })
    .pipe(
      Effect.map((answer) => ({
        status: answer.status,
        contentType: answer.headers["content-type"],
        body: answer.text,
        written,
      })),
    );
};

const NO_EVENT =
  "failed to hydrate events from request: non-engage request missing event name attribute";
const NO_VARIANT =
  "failed to parse request: data did not match any variant of untagged enum RawRequest";

const ok = { event: "x", distinct_id: "u", properties: { token: "phc_a" } };

layer(app.testApp)("capture refuses what PostHog's capture refuses", (it) => {
  it.effect(
    "refuses a request with an event uuid that isn't one, storing nothing",
    () =>
      Effect.gen(function* test() {
        const answer = yield* send("/e/", { ...ok, uuid: "not-a-uuid" });
        expect(answer).toMatchObject({ status: 400, body: NO_VARIANT });
        expect(answer.written).toEqual([]);
      }),
  );

  it.effect.each([
    "0193F6D2-7C1E-7000-8000-000000000001",
    "0193f6d27c1e70008000000000000001",
    "{0193f6d2-7c1e-7000-8000-000000000001}",
    "urn:uuid:0193f6d2-7c1e-7000-8000-000000000001",
  ])("takes the event uuid %s in any form Rust's uuid parses", (uuid) =>
    Effect.gen(function* test() {
      const answer = yield* send("/e/", { ...ok, uuid });
      expect(answer.status).toBe(200);
      expect(answer.written[0]?.uuid).toBe(
        "0193f6d2-7c1e-7000-8000-000000000001",
      );
    }),
  );

  it.effect(
    "gives each event with the empty uuid of posthog-go before 1.9.1 its own",
    () =>
      Effect.gen(function* test() {
        const answer = yield* send("/batch/", {
          api_key: "phc_a",
          batch: [
            { event: "paid", distinct_id: "u", uuid: "" },
            { event: "paid", distinct_id: "u", uuid: "" },
          ],
        });
        expect(answer.status).toBe(200);
        expect(answer.written.map(({ event }) => event)).toEqual([
          "paid",
          "paid",
        ]);
        const uuids = answer.written.map(({ uuid }) => uuid);
        expect(uuids.every((uuid) => /^[\da-f-]{36}$/u.test(uuid))).toBe(true);
        expect(new Set(uuids).size).toBe(2);
      }),
  );

  it.effect.each<readonly [string, string, unknown, number, string]>([
    [
      "an event without a token",
      "/e/",
      { event: "x", properties: { distinct_id: "u" } },
      401,
      "event submitted without an api_key",
    ],
    [
      "a batch without a token",
      "/batch/",
      { batch: [{ event: "x", distinct_id: "u" }] },
      400,
      NO_EVENT,
    ],
    [
      "events with different tokens",
      "/batch/",
      [ok, { ...ok, properties: { token: "phc_b" } }],
      401,
      "batch submitted with inconsistent api_key values",
    ],
    [
      "a personal API key",
      "/e/",
      { ...ok, properties: { token: "phx_secret" } },
      401,
      "API key is not valid: personal_api_key",
    ],
    [
      "a secret project key",
      "/i/v0/e/",
      { ...ok, api_key: "phs_secret" },
      401,
      "API key is not valid: secret_key",
    ],
    [
      "an empty token",
      "/e/",
      { ...ok, properties: { token: "" } },
      401,
      "API key is not valid: empty",
    ],
    [
      "a token over 64 characters",
      "/e/",
      { ...ok, properties: { token: `phc_${"a".repeat(61)}` } },
      401,
      "API key is not valid: too_long",
    ],
    [
      "a batch whose sent_at is not a string",
      "/batch/",
      {
        api_key: "phc_a",
        sent_at: 123,
        batch: [{ event: "x", distinct_id: "u" }],
      },
      400,
      NO_EVENT,
    ],
    [
      "an empty batch",
      "/batch/",
      { api_key: "phc_a", batch: [] },
      400,
      "request holds no event",
    ],
    ["an empty array", "/s/", [], 400, "request holds no event"],
    [
      "an event without a name",
      "/e/",
      { distinct_id: "u", properties: { token: "phc_a" } },
      400,
      NO_EVENT,
    ],
    [
      "an array holding an event without a name",
      "/e/",
      [ok, { distinct_id: "u", properties: { token: "phc_a" } }],
      400,
      NO_VARIANT,
    ],
    [
      "an event with an empty name",
      "/capture/",
      { ...ok, event: "" },
      400,
      "event submitted with an empty event name",
    ],
    [
      "an event without a distinct_id",
      "/e/",
      { event: "x", properties: { token: "phc_a" } },
      400,
      "event submitted without a distinct_id",
    ],
    [
      "a blank distinct_id, anywhere in the batch",
      "/batch/",
      { api_key: "phc_a", batch: [ok, { ...ok, distinct_id: "  " }] },
      400,
      "event submitted without a distinct_id",
    ],
    [
      "a null distinct_id",
      "/e/",
      {
        ...ok,
        distinct_id: null,
        properties: { token: "phc_a", distinct_id: null },
      },
      400,
      "event submitted without a distinct_id",
    ],
  ])("refuses %s", ([, path, payload, status, message]) =>
    Effect.gen(function* test() {
      const response = yield* send(path, payload);
      expect(response).toEqual({
        status,
        contentType: "text/plain; charset=utf-8",
        body: message,
        written: [],
      });
    }),
  );

  it.effect.each([5, "x", true, null])(
    "refuses a base64 body holding %j as matching no request shape",
    (value) =>
      Effect.gen(function* test() {
        const { written, sink } = capturing();
        const answer = yield* app.call(
          "/e/?compression=base64",
          { method: "POST", body: btoa(JSON.stringify(value)) },
          { sink },
        );
        expect(answer.status).toBe(400);
        expect(answer.text).toBe(NO_VARIANT);
        expect(written).toEqual([]);
      }),
  );
});

layer(app.testApp)("capture accepts what PostHog's capture accepts", (it) => {
  it.effect(
    "takes the batch's token over its events', and any distinct_id value",
    () =>
      Effect.gen(function* test() {
        const response = yield* send("/batch/", {
          api_key: "phc_a",
          batch: [
            { event: "a", distinct_id: 42, properties: { token: "phc_b" } },
            { event: "b", $distinct_id: "u", $token: "phc_c" },
            { event: "c", properties: { distinct_id: { id: 1 } } },
            { event: "d", distinct_id: true },
          ],
        });
        expect(response.status).toBe(200);
        expect(
          response.written.map((event) => [event.token, event.distinctId]),
        ).toEqual([
          ["phc_a", "42"],
          ["phc_a", "u"],
          ["phc_a", '{"id":1}'],
          ["phc_a", "true"],
        ]);
      }),
  );

  it.effect(
    "takes a lone event's token from $token, api_key or its properties",
    () =>
      Effect.gen(function* test() {
        const responses = yield* Effect.all(
          [
            { event: "x", distinct_id: "u", $token: "phc_a" },
            { event: "x", distinct_id: "u", api_key: "phc_a" },
            { event: "x", $distinct_id: "u", properties: { token: "phc_a" } },
          ].map((payload) => send("/e/", payload)),
        );
        expect(
          responses.map((response) => [
            response.status,
            response.written.map((event) => event.token),
          ]),
        ).toEqual([
          [200, ["phc_a"]],
          [200, ["phc_a"]],
          [200, ["phc_a"]],
        ]);
      }),
  );

  it.effect(
    "reads an event whose batch field is not a list of events as that one event",
    () =>
      Effect.gen(function* test() {
        const response = yield* send("/e/", {
          event: "x",
          distinct_id: "u",
          token: "phc_a",
          batch: [1],
        });
        expect(response.status).toBe(200);
        expect(
          response.written.map((event) => [
            event.token,
            event.event,
            event.distinctId,
          ]),
        ).toEqual([["phc_a", "x", "u"]]);
      }),
  );

  it.effect("ignores $performance_event, whatever it lacks", () =>
    Effect.gen(function* test() {
      const performance = { event: "$performance_event" };
      const mixed = yield* send("/batch/", {
        api_key: "phc_a",
        batch: [performance, ok],
      });
      expect(mixed.status).toBe(200);
      expect(mixed.written.map(({ event }) => event)).toEqual(["x"]);
      const alone = yield* send("/e/", [performance]);
      expect(alone).toMatchObject({ status: 200, written: [] });
    }),
  );

  it.effect("accepts an unknown but well-formed token, as PostHog does", () =>
    Effect.gen(function* test() {
      const response = yield* send("/e/", {
        ...ok,
        properties: { token: "phc_nobody" },
      });
      expect(response.status).toBe(200);
    }),
  );
});
