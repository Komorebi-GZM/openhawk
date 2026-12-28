import { expect, layer } from "@effect/vitest";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";

import { testApp } from "../testing/app.ts";
import {
  body,
  capturing,
  compress,
  event,
  headers,
  MAX,
  post,
  UUID_A,
  UUID_B,
  WIRE_MAX,
} from "./capture-v1.test-support.ts";

layer(testApp)("capture v1 (/i/v1/analytics/events)", (it) => {
  it.effect(
    "stores a posthog-node 6 batch and answers one result per uuid",
    () =>
      Effect.gen(function* test() {
        const { written, sink } = capturing();
        const response = yield* post(
          {
            body: body([
              event({
                distinct_id: "user-1\u0081",
                session_id: "0199F6A2-7C1E-7B3D-9A4F-5E6D7C8B9A0F",
                window_id: "w-1",
                options: { cookieless_mode: "off" },
                properties: { plan: "pro", $set: { email: "a@example.com" } },
              }),
            ]),
          },
          { sink },
        );
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          results: { [UUID_A]: { result: "ok" } },
        });
        expect(written).toHaveLength(1);
        expect(written[0]).toMatchObject({
          token: "phc_v1",
          uuid: UUID_A,
          event: "signed_up",
          distinctId: "user-1\u0081",
        });
        expect(written[0]?.properties).toMatchObject({
          plan: "pro",
          $session_id: "0199f6a2-7c1e-7b3d-9a4f-5e6d7c8b9a0f",
          $window_id: "w-1",
          $cookieless_mode: false,
          $lib: "posthog-node",
          $lib_version: "6.8.3",
          $set: { email: "a@example.com" },
        });
      }),
  );

  it.effect(
    "corrects the event time by the request's clock skew unless told not to",
    () =>
      Effect.gen(function* test() {
        const { written, sink } = capturing();
        yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12));
        const now = yield* Clock.currentTimeMillis;
        const ahead = headers({
          "posthog-request-timestamp": new Date(
            now + 60 * 60 * 1000,
          ).toISOString(),
        });
        const sentAt = new Date(now + 60 * 60 * 1000 - 5000).toISOString();
        yield* post(
          {
            headers: ahead,
            body: body([
              event({ timestamp: sentAt }),
              event({
                uuid: UUID_B,
                timestamp: "2026-12-01T00:00:00Z",
                options: { disable_skew_correction: true },
              }),
            ]),
          },
          { sink },
        );
        const skewed = Date.parse(written[0]?.timestamp ?? "");
        expect(Math.abs(skewed - (now - 5000))).toBeLessThan(2000);
        expect(written[1]?.timestamp).toBe("2026-12-01T00:00:00.000Z");
        expect(written[1]?.properties["$ignore_sent_at"]).toBe(true);
      }),
  );

  it.effect("reads gzip, deflate and the path with a trailing slash", () =>
    Effect.gen(function* test() {
      const gzipped = compress(body([event()]), "gzip");
      const deflated = compress(body([event()]), "deflate");
      const responses = yield* Effect.all([
        post({
          path: "/i/v1/analytics/events/",
          headers: headers({ "content-encoding": "gzip" }),
          body: gzipped,
        }),
        post({
          headers: headers({ "content-encoding": "deflate" }),
          body: deflated,
        }),
      ]);
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          results: { [UUID_A]: { result: "ok" } },
        });
      }
    }),
  );

  it.effect("reads zstd as posthog-node compresses it", () =>
    Effect.gen(function* test() {
      const response = yield* post({
        headers: headers({ "content-encoding": "zstd" }),
        body: compress(body([event()]), "zstd"),
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        results: { [UUID_A]: { result: "ok" } },
      });
    }),
  );

  it.effect.each(["gzip", "zstd"] as const)(
    "accepts a %s posthog-node batch of over 5 MiB decompressed",
    (encoding) =>
      Effect.gen(function* test() {
        const { written, sink } = capturing();
        const batch = Array.from({ length: 1000 }, (_unused, index) =>
          event({
            uuid: `0193f6d2-7c1e-7000-8000-${index.toString(16).padStart(12, "0")}`,
            properties: { blob: "x".repeat(5400) },
          }),
        );
        const text = body(batch);
        expect(text.length).toBeGreaterThan(5 * 1024 * 1024);
        const response = yield* post(
          {
            headers: headers({ "content-encoding": encoding }),
            body: compress(text, encoding),
          },
          { sink },
        );
        expect(response.status).toBe(200);
        expect(written).toHaveLength(1000);
      }),
  );

  it.effect("refuses JSON nested past the depth cap", () =>
    Effect.gen(function* test() {
      const nested = `${"[".repeat(129)}${"]".repeat(129)}`;
      const response = yield* post({
        body: body([event({ properties: { deep: "[[" } })]).replace(
          '"[["',
          nested,
        ),
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: "request_parsing_error",
        error_description:
          "Failed to parse request body: nesting deeper than 128 levels.",
      });
    }),
  );

  it.effect("answers 413 beyond 2,000 events or 6 MiB decompressed", () =>
    Effect.gen(function* test() {
      const batch = Array.from({ length: 2001 }, () => event());
      expect((yield* post({ body: body(batch) })).status).toBe(413);
      const huge = body([event({ properties: { blob: "x".repeat(MAX) } })]);
      const sent = [
        ["gzip", compress(huge, "gzip")],
        ["deflate", compress(huge, "deflate")],
        ["zstd", compress(huge, "zstd")],
      ] as const;
      for (const [, compressed] of sent) {
        expect(compressed.byteLength).toBeLessThan(WIRE_MAX);
      }
      const responses = yield* Effect.all(
        sent.map(([encoding, compressed]) =>
          post({
            headers: headers({ "content-encoding": encoding }),
            body: compressed,
          }),
        ),
      );
      for (const response of responses) {
        expect(response.status).toBe(413);
        expect(response.body).toEqual({
          error: "payload_too_large",
          error_description: "payload too large: request body",
          error_uri: "https://posthog.com/docs/api",
        });
      }
    }),
  );

  it.effect.each(["gzip", "deflate", "zstd"])(
    "refuses a body that isn't %s with request_decoding_error",
    (encoding) =>
      Effect.gen(function* test() {
        const response = yield* post({
          headers: headers({ "content-encoding": encoding }),
          body: body([event()]),
        });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({
          error: "request_decoding_error",
          error_description: "Failed to decode request body.",
        });
      }),
  );

  it.effect.each([
    UUID_A.replaceAll("-", ""),
    `{${UUID_A}}`,
    `urn:uuid:${UUID_A}`,
  ])("takes the uuid %s of an event or a request", (uuid) =>
    Effect.gen(function* test() {
      const { written, sink } = capturing();
      const response = yield* post(
        {
          headers: headers({ "posthog-request-id": uuid }),
          body: body([event({ uuid }), event({ uuid: UUID_B })]),
        },
        { sink },
      );
      expect(response.status).toBe(200);
      expect(written.map((stored) => stored.uuid)).toEqual([UUID_A, UUID_B]);
    }),
  );
});

layer(testApp)("the events of a v1 batch", (it) => {
  it.effect("drops an event whose time doesn't exist", () =>
    Effect.gen(function* test() {
      yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12));
      const { written, sink } = capturing();
      const times = [
        "2026-02-29T01:00:00Z",
        "2026-04-31T01:00:00+02:00",
        "2026-02-28T24:00:00Z",
        "2024-02-29T01:00:00Z",
      ];
      const ids = times.map(
        (_time, index) => `0193f6d2-7c1e-7000-8000-00000000030${index}`,
      );
      const response = yield* post(
        {
          body: body(
            times.map((timestamp, index) =>
              event({ uuid: ids[index], timestamp }),
            ),
          ),
        },
        { sink },
      );
      const dropped = { result: "drop", details: "invalid_event_timestamp" };
      expect(response.body).toEqual({
        results: {
          [ids[0] ?? ""]: dropped,
          [ids[1] ?? ""]: dropped,
          [ids[2] ?? ""]: dropped,
          [ids[3] ?? ""]: { result: "ok" },
        },
      });
      expect(written.map(({ timestamp }) => timestamp)).toEqual([
        "2024-02-29T01:00:00.000Z",
      ]);
    }),
  );

  it.effect.each([
    ["0x0", undefined],
    ["0b1", undefined],
    ["Infinity", undefined],
    ["1e400", undefined],
    ["+.0", false],
    ["0e5", false],
    ["-1.5E+2", true],
    ["2.", true],
  ])("reads the option %j as the number PostHog reads", ([sent, flag]) =>
    Effect.gen(function* test() {
      const { written, sink } = capturing();
      yield* post(
        { body: body([event({ options: { process_person_profile: sent } })]) },
        { sink },
      );
      expect(
        written.map(({ properties }) => properties["$process_person_profile"]),
      ).toEqual(flag === undefined ? [] : [flag]);
    }),
  );

  it.effect("drops an event whose properties are null, not one without", () =>
    Effect.gen(function* test() {
      const { written, sink } = capturing();
      const response = yield* post(
        {
          body: body([
            event({ properties: null }),
            event({ uuid: UUID_B, properties: undefined }),
          ]),
        },
        { sink },
      );
      expect(response.body).toEqual({
        results: {
          [UUID_A]: { result: "drop", details: "malformed_event_properties" },
          [UUID_B]: { result: "ok" },
        },
      });
      expect(written.map(({ uuid }) => uuid)).toEqual([UUID_B]);
    }),
  );

  it.effect("drops bad events one by one, and reports duplicate uuids", () =>
    Effect.gen(function* test() {
      const { written, sink } = capturing();
      const ids = [1, 2, 3, 4, 5, 6, 7].map(
        (index) => `0193f6d2-7c1e-7000-8000-00000000010${index}`,
      );
      const response = yield* post(
        {
          body: body([
            event({ uuid: ids[0], distinct_id: "" }),
            event({ uuid: ids[1], event: "" }),
            event({ uuid: ids[2], timestamp: "yesterday" }),
            event({
              uuid: ids[3],
              options: { process_person_profile: "maybe" },
            }),
            event({ uuid: ids[4], distinct_id: "anonymous" }),
            event({ uuid: ids[5] }),
            event({ uuid: ids[5], event: "again" }),
            event({ uuid: ids[6], event: "$snapshot" }),
          ]),
        },
        { sink },
      );
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        results: {
          [ids[0] ?? ""]: { result: "drop", details: "missing_distinct_id" },
          [ids[1] ?? ""]: { result: "drop", details: "missing_event_name" },
          [ids[2] ?? ""]: {
            result: "drop",
            details: "invalid_event_timestamp",
          },
          [ids[3] ?? ""]: { result: "drop", details: "invalid_options" },
          [ids[4] ?? ""]: {
            result: "warning",
            details: "person_processing_disabled",
          },
          [ids[5] ?? ""]: { result: "ok", duplicates_dropped: 1 },
          [ids[6] ?? ""]: {
            result: "drop",
            details: "snapshot_requires_replay_endpoint",
          },
        },
      });
      expect(written.map((stored) => stored.event)).toEqual([
        "signed_up",
        "signed_up",
      ]);
      expect(written[0]?.properties["$process_person_profile"]).toBe(false);
    }),
  );
});
