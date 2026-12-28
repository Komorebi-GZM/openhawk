import { gzipSync } from "node:zlib";

import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { MAX_BODY_BYTES } from "./decode-body.ts";
import type { IngestEvent } from "./envelope.ts";
import { EventSink } from "./event-sink.ts";
import { CAPTURE_PATHS } from "./sdk-paths.ts";

const RECEIVED = Date.UTC(2026, 11, 24, 12);

const send = (path: string, sent: Sent = {}) =>
  Effect.gen(function* sendEvents() {
    const written: IngestEvent[] = [];
    const sink = EventSink.of({
      write: (events) =>
        Effect.sync(() => {
          written.push(...events);
        }),
    });
    yield* TestClock.setTime(RECEIVED);
    const { status, text } = yield* app.call(path, sent, { sink });
    return { status, text, written };
  });

const EVENT = {
  event: "bought",
  distinct_id: "ann",
  properties: { token: "phc_a", name: "é ü+/ 日本 ~~>>??" },
};
const json = JSON.stringify(EVENT);
const inBase64 = Buffer.from(json).toString("base64");
const query = (params: Readonly<Record<string, string>>) =>
  new URLSearchParams(params).toString();

const POSTHOG_JS_1_0_0 =
  "/e/?data=eyJldmVudCI6ICJib3VnaHQiLCJwcm9wZXJ0aWVzIjogeyIkb3MiOiAiTGludXgiLCIkYnJvd3NlciI6ICJDaHJvbWUiLCIkY3VycmVudF91cmwiOiAiaHR0cDovL3Nob3AudGVzdC8iLCIkYnJvd3Nlcl92ZXJzaW9uIjogMTU5LCIkc2NyZWVuX2hlaWdodCI6IDcyMCwiJHNjcmVlbl93aWR0aCI6IDEyODAsIiRsaWIiOiAid2ViIiwiJGxpYl92ZXJzaW9uIjogIjEuMC4wIiwiJGluc2VydF9pZCI6ICJ0NWlueHJmNzdibTJucHBsIiwiJHRpbWUiOiAxNzk4MDg2MDY1LjUxOCwiZGlzdGluY3RfaWQiOiAiMWEyYTY0N2ZiNWQxNS0wMDk5NjIxNzMyMzFkNjgtMTUyNTFlMmQtZTEwMDAtMWEyYTY0N2ZiNWUxM2E0IiwiJGRldmljZV9pZCI6ICIxYTJhNjQ3ZmI1ZDE1LTAwOTk2MjE3MzIzMWQ2OC0xNTI1MWUyZC1lMTAwMC0xYTJhNjQ3ZmI1ZTEzYTQiLCIkaW5pdGlhbF9yZWZlcnJlciI6ICIkZGlyZWN0IiwiJGluaXRpYWxfcmVmZXJyaW5nX2RvbWFpbiI6ICIkZGlyZWN0IiwibmFtZSI6ICLDqSDDvCsvIOaXpeacrCIsInByaWNlIjogMywidG9rZW4iOiAicGhjX2EifX0%3D&ip=1&_=1798086065518";

layer(app.testApp)("events sent in the address", (it) => {
  it.effect("stores what posthog-js 1.0.0 sends with api_method GET", () =>
    Effect.gen(function* test() {
      const answer = yield* send(POSTHOG_JS_1_0_0);
      expect(answer).toMatchObject({ status: 200, text: '{"status":"Ok"}' });
      expect(answer.written).toMatchObject([
        {
          token: "phc_a",
          event: "bought",
          distinctId:
            "1a2a647fb5d15-009962173231d68-15251e2d-e1000-1a2a647fb5e13a4",
          properties: { name: "é ü+/ 日本", price: 3, $lib_version: "1.0.0" },
        },
      ]);
    }),
  );

  it.effect.each(
    CAPTURE_PATHS.flatMap((path) =>
      path === "/s" || path === "/i/v0/ai/batch" ? [] : [path, `${path}/`],
    ),
  )("stores an event from a GET to %s", (path) =>
    Effect.gen(function* test() {
      const { status, written } = yield* send(
        `${path}?${query({ data: json })}`,
      );
      expect(status).toBe(200);
      expect(written).toMatchObject([
        { event: "bought", distinctId: "ann", token: "phc_a" },
      ]);
    }),
  );

  // PostHog e7c70865 rust/capture/src/payload/common.rs:82-161
  it.effect.each<readonly [string, string, Sent]>([
    ["JSON", query({ data: json }), {}],
    ["base64", query({ data: inBase64 }), {}],
    [
      "base64 with its hint",
      query({ data: inBase64, compression: "base64" }),
      {},
    ],
    [
      "JSON with a base64 hint",
      query({ data: json, compression: "base64" }),
      {},
    ],
    [
      "gzip in base64",
      query({
        data: gzipSync(json).toString("base64"),
        compression: "gzip-js",
      }),
      {},
    ],
    [
      "gzip in base64 without a hint",
      query({ data: gzipSync(json).toString("base64") }),
      {},
    ],
    ["a HEAD request", query({ data: json }), { method: "HEAD" }],
    [
      "a POST whose body says something else",
      query({ data: json }),
      { method: "POST", body: JSON.stringify({ ...EVENT, event: "body" }) },
    ],
  ])("reads %s", ([, search, sent]) =>
    Effect.gen(function* test() {
      const { status, written } = yield* send(`/e/?${search}`, sent);
      expect(status).toBe(200);
      expect(written).toMatchObject([
        { event: "bought", properties: { name: EVENT.properties.name } },
      ]);
    }),
  );

  it.effect.each<readonly [string, Sent]>([
    ["", {}],
    ["&beacon=1", {}],
    ["", { method: "HEAD" }],
  ])("keeps caches from answering the next event%s", ([search, sent]) =>
    Effect.gen(function* test() {
      const { status, headers } = yield* app.call(
        `/e/?${query({ data: json })}${search}`,
        sent,
        { sink: EventSink.of({ write: () => Effect.void }) },
      );
      expect(status).toBeLessThan(300);
      expect(headers["cache-control"]).toBe("no-store");
    }),
  );

  it.effect("limits a body it doesn't use", () =>
    Effect.gen(function* test() {
      const path = `/e/?${query({ data: json })}`;
      const fits = "x".repeat(MAX_BODY_BYTES);
      expect(
        (yield* send(path, { method: "POST", body: fits })).written,
      ).toHaveLength(1);
      expect(
        yield* send(path, { method: "POST", body: `${fits}x` }),
      ).toMatchObject({ status: 413, written: [] });
    }),
  );

  it.effect("reads the body when data is empty", () =>
    Effect.gen(function* test() {
      const { written } = yield* send("/e/?data=", {
        method: "POST",
        body: json,
      });
      expect(written).toHaveLength(1);
    }),
  );

  it.effect("stores a whole batch, and corrects its clock by _", () =>
    Effect.gen(function* test() {
      const ahead = RECEIVED + 7 * 60 * 60 * 1000;
      const { written } = yield* send(
        `/batch/?_=${ahead}&${query({
          data: JSON.stringify({
            api_key: "phc_b",
            batch: ["one", "two"].map((event) => ({
              event,
              distinct_id: "ann",
              timestamp: new Date(ahead - 1000).toISOString(),
            })),
          }),
        })}`,
      );
      expect(written.map(({ event }) => event)).toEqual(["one", "two"]);
      for (const { token, timestamp } of written) {
        expect(token).toBe("phc_b");
        expect(timestamp).toBe("2026-12-24T11:59:59.000Z");
      }
    }),
  );

  it.effect("stores a nameless person update on /engage as $identify", () =>
    Effect.gen(function* test() {
      const data = JSON.stringify({
        token: "phc_a",
        distinct_id: "ann",
        $set: { plan: "pro" },
      });
      const { written } = yield* send(`/engage/?${query({ data })}`);
      expect(written).toMatchObject([
        { event: "$identify", properties: { $set: { plan: "pro" } } },
      ]);
      expect((yield* send(`/e/?${query({ data })}`)).status).toBe(400);
    }),
  );

  it.effect.each<readonly [string, Sent]>([
    ["", { method: "GET" }],
    ["", { method: "POST" }],
  ])("answers beacon=1 with 204 and no body", ([, { method = "GET" }]) =>
    Effect.gen(function* test() {
      const inAddress = method === "GET";
      const answers = yield* Effect.all(
        ["1", "0"].map((beacon) =>
          send(
            `/e/?${query({ beacon, ...(inAddress ? { data: json } : {}) })}`,
            { method, ...(inAddress ? {} : { body: json }) },
          ),
        ),
      );
      expect(answers.map(({ status, text }) => [status, text])).toEqual([
        [204, ""],
        [200, '{"status":"Ok"}'],
      ]);
      expect(answers.flatMap(({ written }) => written)).toHaveLength(2);
    }),
  );

  it.effect.each([
    [
      "no token",
      { event: "x", distinct_id: "u" },
      401,
      "event submitted without an api_key",
    ],
    [
      "a personal API key",
      { ...EVENT, properties: { token: "phx_a" } },
      401,
      "API key is not valid: personal_api_key",
    ],
    [
      "no distinct_id",
      { event: "x", token: "phc_a" },
      400,
      "event submitted without a distinct_id",
    ],
    ["an empty batch", [], 400, "request holds no event"],
    [
      "an event over the size limit",
      {
        ...EVENT,
        long: "x",
        properties: { ...EVENT.properties, long: "x".repeat(2 ** 20) },
      },
      413,
      "maximum event size exceeded: Event rejected by kafka during send",
    ],
  ] as const)("refuses %s as a POST does", ([, payload, status, text]) =>
    Effect.gen(function* test() {
      const body = JSON.stringify(payload);
      const refused = { status, text, written: [] };
      expect(yield* send("/e/", { method: "POST", body })).toEqual(refused);
      expect(yield* send(`/e/?${query({ data: body })}`)).toEqual(refused);
    }),
  );

  it.effect("refuses data that expands past the limit", () =>
    Effect.gen(function* test() {
      const bomb = gzipSync("x".repeat(6 * 1024 * 1024 + 1));
      const { status, written } = yield* send(
        `/e/?${query({ data: bomb.toString("base64") })}`,
      );
      expect(status).toBe(413);
      expect(written).toEqual([]);
    }),
  );

  it.effect("refuses data it can't read", () =>
    Effect.gen(function* test() {
      for (const data of ["hello world", '{"event"', "aGVsbG8="]) {
        const { status, written } = yield* send(`/e/?${query({ data })}`);
        expect(status, data).toBe(400);
        expect(written).toEqual([]);
      }
    }),
  );

  it.effect("still refuses events in the address on the v1 path", () =>
    Effect.gen(function* test() {
      expect(
        (yield* send(`/i/v1/analytics/events?${query({ data: json })}`)).status,
      ).toBe(405);
    }),
  );
});
