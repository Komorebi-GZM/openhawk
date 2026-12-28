import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  fastClock,
  fastPageview,
  now,
  parse,
  SEVEN_HOURS_MS,
} from "./envelope.test-support.ts";

describe("normalize", () => {
  it.effect(
    "replaces NUL and lone surrogates at any depth, but not in snapshots",
    () =>
      Effect.gen(function* test() {
        const [plain, snapshot] = yield* parse([
          {
            event: "a\u0000b",
            properties: {
              token: "phc_a",
              distinct_id: "u",
              "k\u0000": ["x\uD800", { deep: "\u0000" }],
            },
          },
          {
            event: "$snapshot",
            properties: {
              token: "phc_a",
              distinct_id: "u",
              $snapshot_data: [{ data: "raw\u0000" }],
            },
          },
        ]);
        expect(plain?.event).toBe("a\uFFFDb");
        expect(plain?.properties["k\uFFFD"]).toEqual([
          "x\uFFFD",
          { deep: "\uFFFD" },
        ]);
        expect(snapshot?.properties["$snapshot_data"]).toEqual([
          { data: "raw\u0000" },
        ]);
      }),
  );

  it.effect("flattens a posthog-js array, token and id from properties", () =>
    Effect.gen(function* test() {
      const events = yield* parse([
        {
          event: "$pageview",
          uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
          properties: { token: "phc_a", distinct_id: "user-1" },
          timestamp: "2026-12-07T11:59:00.000Z",
        },
      ]);
      expect(events).toEqual([
        expect.objectContaining({
          token: "phc_a",
          uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
          event: "$pageview",
          distinctId: "user-1",
          timestamp: "2026-12-07T11:59:00.000Z",
          receivedAt: now.toISOString(),
        }),
      ]);
    }),
  );

  it.effect("reads a posthog-node batch: api_key, numeric distinct_id", () =>
    Effect.gen(function* test() {
      const events = yield* parse({
        api_key: "phc_b",
        batch: [{ event: "signup", distinct_id: 42 }],
      });
      expect(events[0]).toMatchObject({ token: "phc_b", distinctId: "42" });
      expect(events[0]?.uuid).toMatch(/^[\da-f-]{36}$/u);
    }),
  );

  it.effect(
    "reads a date-only timestamp as that date at the time it arrived, as PostHog does",
    () =>
      Effect.gen(function* test() {
        const events = yield* parse({
          api_key: "phc_b",
          batch: [
            { event: "signup", distinct_id: "u", timestamp: "2026-12-06" },
          ],
        });
        expect(events[0]?.timestamp).toBe("2026-12-06T12:00:00.000Z");
      }),
  );

  it.effect.each([
    ["1700000000", "2023-11-14T22:13:20.000Z"],
    ["1700000000123", "2023-11-14T22:13:20.123Z"],
    ["1700000000123000000", "2023-11-14T22:13:20.123Z"],
    ["2023-01-02T03:04:05+03", "2023-01-02T00:04:05.000Z"],
    ["2023-01-02T03:04:05.123456-05", "2023-01-02T08:04:05.123Z"],
    ["2023-01-02 03:04:05+00", "2023-01-02T03:04:05.000Z"],
    ["170000000", "2026-12-07T12:00:00.000Z"],
  ])("reads the timestamp %s as PostHog does", ([timestamp, stored]) =>
    Effect.gen(function* test() {
      const events = yield* parse({
        api_key: "phc_b",
        batch: [{ event: "x", distinct_id: "u", timestamp }],
      });
      expect(events[0]?.timestamp).toBe(stored);
    }),
  );

  it.effect("moves timestamps by the client's clock skew (sent_at)", () =>
    Effect.gen(function* test() {
      const events = yield* parse({
        api_key: "phc_b",
        sent_at: "2026-12-07T12:10:00.000Z",
        batch: [
          {
            event: "x",
            distinct_id: "u",
            timestamp: "2026-12-07T12:09:00.000Z",
          },
        ],
      });
      expect(events[0]?.timestamp).toBe("2026-12-07T11:59:00.000Z");
    }),
  );

  it.effect(
    "moves timestamps by the skew posthog-js sends as _ when the body has no sent_at",
    () =>
      Effect.gen(function* test() {
        const events = yield* parse(
          [fastPageview],
          `ver=1.395.0&_=${fastClock}`,
        );
        expect(events[0]?.timestamp).toBe("2026-12-07T11:59:59.000Z");
      }),
  );

  it.effect(
    "carries the clock skew it corrected by, and none without a sent_at",
    () =>
      Effect.gen(function* test() {
        expect(
          (yield* parse([fastPageview], `_=${fastClock}`))[0]?.clockSkewMs,
        ).toBe(SEVEN_HOURS_MS);
        expect((yield* parse([fastPageview]))[0]).not.toHaveProperty(
          "clockSkewMs",
        );
      }),
  );

  it.effect("takes sent_at from the body over _", () =>
    Effect.gen(function* test() {
      const events = yield* parse(
        {
          api_key: "phc_b",
          sent_at: "2026-12-07T12:10:00.000Z",
          batch: [
            {
              event: "x",
              distinct_id: "u",
              timestamp: "2026-12-07T12:09:00.000Z",
            },
          ],
        },
        `_=${fastClock}`,
      );
      expect(events[0]?.timestamp).toBe("2026-12-07T11:59:00.000Z");
    }),
  );

  it.effect("falls back on _ when the body's sent_at does not parse", () =>
    Effect.gen(function* test() {
      const events = yield* parse(
        { api_key: "phc_b", sent_at: "soon", batch: [fastPageview] },
        `_=${fastClock}`,
      );
      expect(events[0]?.timestamp).toBe("2026-12-07T11:59:59.000Z");
    }),
  );

  it.effect("reads the clock from a sent_at query parameter too", () =>
    Effect.gen(function* test() {
      const events = yield* parse([fastPageview], `sent_at=${fastClock}`);
      expect(events[0]?.timestamp).toBe("2026-12-07T11:59:59.000Z");
    }),
  );

  it.effect(
    "falls back on _ when the body's sent_at is a date with no time",
    () =>
      Effect.gen(function* test() {
        const events = yield* parse(
          { api_key: "phc_b", sent_at: "2026-12-07", batch: [fastPageview] },
          `_=${fastClock}`,
        );
        expect(events[0]?.timestamp).toBe("2026-12-07T11:59:59.000Z");
      }),
  );

  it.effect.each([
    [
      "an hour-only offset",
      "2026-12-07T14:10:00+02",
      "2026-12-07T12:09:00.000Z",
    ],
    [
      "a leap second at a month's end",
      "2026-11-30T23:59:60Z",
      "2026-11-30T23:58:59.999Z",
    ],
    [
      "ten fraction digits",
      "2026-12-07T12:10:00.0000000001Z",
      "2026-12-07T12:09:00.000Z",
    ],
    [
      "an offset colon and no minutes",
      "2026-12-07T14:10:00+02:",
      "2026-12-07T12:09:00.000Z",
    ],
    ["a decimal comma", "2026-12-07T12:10:00,000Z", "2026-12-07T12:09:00.000Z"],
    ["a basic offset", "2026-12-07T07:10:00-0500", "2026-12-07T12:09:00.000Z"],
    ["the basic format", "20261207T121000Z", "2026-12-07T12:09:00.000Z"],
    ["fractional minutes", "2026-12-07T12:09,5Z", "2026-12-07T12:09:00.000Z"],
    ["a fractional hour", "2026-12-07T12,25Z", "2026-12-07T12:14:00.000Z"],
    ["an ordinal date", "2026-341T12:10Z", "2026-12-07T12:09:00.000Z"],
    ["a week date", "2026-W50-1T12:10:00Z", "2026-12-07T12:09:00.000Z"],
    ["a two-digit year", "0099-12-07T12:10:00Z", "0099-12-07T12:09:00.000Z"],
  ])("reads a body sent_at with %s as PostHog does", ([, sentAt, timestamp]) =>
    Effect.gen(function* test() {
      const events = yield* parse({
        api_key: "phc_b",
        sent_at: sentAt,
        batch: [{ event: "x", distinct_id: "u", timestamp }],
      });
      expect(events[0]?.timestamp).toBe(
        sentAt === "2026-12-07T12:09,5Z"
          ? "2026-12-07T11:59:30.000Z"
          : "2026-12-07T11:59:00.000Z",
      );
    }),
  );

  it.effect.each([
    ["an impossible date", "2026-02-30T12:00:00Z"],
    ["no offset", "2026-12-07T12:00:00"],
    ["a week past the year's last", "2026-W54-1T12:00:00Z"],
    ["mixed basic and extended parts", "20261207T12:10:00Z"],
    ["a colon offset in the basic format", "20261207T121000+05:30"],
    ["an hour with no minutes in the extended format", "2026-12-07T12Z"],
    ["a leap second before a month's end", "2026-12-07T12:09:60Z"],
    [
      "a fraction that rounds to a whole second",
      "2026-12-07T12:10:00.9999999998Z",
    ],
  ])("falls back on _ when the body's sent_at has %s", ([, sentAt]) =>
    Effect.gen(function* test() {
      const events = yield* parse(
        { api_key: "phc_b", sent_at: sentAt, batch: [fastPageview] },
        `_=${fastClock}`,
      );
      expect(events[0]?.timestamp).toBe("2026-12-07T11:59:59.000Z");
    }),
  );

  it.effect(
    "stamps an event at the epoch when the skew moves it into year 0",
    () =>
      Effect.gen(function* test() {
        const yearZero = new Date(Date.UTC(2000, 5, 1));
        yearZero.setUTCFullYear(0);
        const events = yield* parse(
          [
            {
              event: "x",
              properties: { token: "phc_a", distinct_id: "u" },
              timestamp: "2000-06-01T00:00:00Z",
            },
          ],
          `_=${now.getTime() + Date.UTC(2000, 5, 1) - yearZero.getTime()}`,
        );
        expect(events[0]?.timestamp).toBe("1970-01-01T00:00:00.000Z");
      }),
  );

  it.effect("leaves an event with $ignore_sent_at uncorrected", () =>
    Effect.gen(function* test() {
      const events = yield* parse(
        [
          {
            ...fastPageview,
            properties: { ...fastPageview.properties, $ignore_sent_at: true },
          },
        ],
        `_=${fastClock}`,
      );
      expect(events[0]?.timestamp).toBe(fastPageview.timestamp);
    }),
  );

  it.effect(
    "leaves an event with $ignore_sent_at uncorrected by the body's sent_at",
    () =>
      Effect.gen(function* test() {
        const events = yield* parse({
          api_key: "phc_b",
          sent_at: new Date(fastClock).toISOString(),
          batch: [
            {
              ...fastPageview,
              properties: { ...fastPageview.properties, $ignore_sent_at: true },
            },
            fastPageview,
          ],
        });
        expect(events.map(({ timestamp }) => timestamp)).toEqual([
          fastPageview.timestamp,
          "2026-12-07T11:59:59.000Z",
        ]);
      }),
  );
});

it.effect(
  "keeps C1 characters and replaces NUL in ids and identity links",
  () =>
    Effect.gen(function* test() {
      const ids = ["u\u0085", "u\u0086", "u\u0000"];
      const events = yield* parse(
        ids.flatMap((id) => [
          {
            event: "$identify",
            distinct_id: id,
            properties: { token: "phc_a", $anon_distinct_id: id },
          },
          {
            event: "$create_alias",
            properties: { token: "phc_a", distinct_id: id, alias: id },
          },
        ]),
      );
      const stored = ["u\u0085", "u\u0086", "u\uFFFD"].flatMap((id) => [
        id,
        id,
      ]);
      expect(events.map((item) => item.distinctId)).toEqual(stored);
      const links = events.map(
        (item) =>
          item.properties["$anon_distinct_id"] ?? item.properties["alias"],
      );
      expect(links).toEqual(stored);
    }),
);
