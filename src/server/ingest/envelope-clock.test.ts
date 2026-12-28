import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

import { checkCapture } from "./capture-check.ts";
import {
  fastClock,
  fastPageview,
  now,
  parse,
} from "./envelope.test-support.ts";
import { normalize } from "./envelope.ts";

describe("normalize by the query clock", () => {
  it.effect.each([
    ["seconds, which read as 1970", String(Math.floor(fastClock / 1000))],
    ["before 2021", String(Date.UTC(2020, 11, 31, 23, 59, 59))],
    ["past year 9999", "253402300800000"],
  ])("ignores a _ that is %s, as PostHog does", ([, value]) =>
    Effect.gen(function* test() {
      const events = yield* parse([fastPageview], `_=${value}`);
      expect(events[0]?.timestamp).toBe(fastPageview.timestamp);
    }),
  );

  it.effect.each([
    ["not an integer", `${fastClock}.5`],
    ["not a number", "soon"],
    ["empty", ""],
    ["past the signed 64-bit range", "9223372036854775808"],
  ])(
    "ignores a _ that is %s, where PostHog's capture refuses the request",
    ([, value]) =>
      Effect.gen(function* test() {
        const events = yield* parse([fastPageview], `_=${value}`);
        expect(events[0]?.timestamp).toBe(fastPageview.timestamp);
      }),
  );

  it.effect.each([
    ["a repeated _", `_=${fastClock}&_=${now.getTime()}`],
    ["both _ and sent_at", `_=${fastClock}&sent_at=${now.getTime()}`],
  ])(
    "takes the first _ from a query with %s, where PostHog's capture refuses the request",
    ([, query]) =>
      Effect.gen(function* test() {
        expect((yield* parse([fastPageview], query))[0]?.timestamp).toBe(
          "2026-12-07T11:59:59.000Z",
        );
      }),
  );

  it.effect("turns offset into a time before now", () =>
    Effect.gen(function* test() {
      const events = yield* parse({
        api_key: "phc_b",
        batch: [{ event: "x", distinct_id: "u", offset: 5000 }],
      });
      expect(events[0]?.timestamp).toBe("2026-12-07T11:59:55.000Z");
    }),
  );

  it.effect.each<readonly [string, Record<string, unknown>, string]>([
    [
      "offset wins over timestamp",
      { offset: 1000, timestamp: "2020-01-01T00:00:00Z" },
      "2026-12-07T11:59:59.000Z",
    ],
    ...[2 ** 63, -83e14].flatMap(
      (offset): [string, Record<string, unknown>, string][] => [
        [
          `an offset of ${offset} gives way to timestamp`,
          { offset, timestamp: "2026-12-07T11:00:00Z" },
          "2026-12-07T11:00:00.000Z",
        ],
        [
          `an offset of ${offset} without timestamp becomes now`,
          { offset },
          now.toISOString(),
        ],
      ],
    ),
    [
      "22h ahead is kept",
      { timestamp: "2026-12-08T10:00:00.000Z" },
      "2026-12-08T10:00:00.000Z",
    ],
    [
      "over 23h ahead becomes now",
      { timestamp: "2026-12-08T12:00:00.000Z" },
      now.toISOString(),
    ],
    [
      "a month back is kept",
      { timestamp: "2026-11-07T12:00:00.000Z" },
      "2026-11-07T12:00:00.000Z",
    ],
    [
      "an unparseable timestamp becomes now",
      { timestamp: "yesterday-ish" },
      now.toISOString(),
    ],
    ...["2023-01", "2023", "1", "version 5", "May 27 02:45:27"].map(
      (timestamp): [string, Record<string, unknown>, string] => [
        `${timestamp} names no day of a year, so now`,
        { timestamp },
        now.toISOString(),
      ],
    ),
    ...[
      "Tue, 1 Jul 2003 08:52:37 GMT",
      "Tue Jul 01 08:52:37 UTC 2003",
      "Jul 1, 2003 08:52:37 GMT",
      "1-Jul-2003 08:52:37 GMT",
      "2003-7-1 08:52:37 GMT",
      "2003/07/01 08:52:37 GMT",
      "07/01/2003 08:52:37 GMT",
    ].map((timestamp): [string, Record<string, unknown>, string] => [
      `${timestamp} is kept`,
      { timestamp },
      "2003-07-01T08:52:37.000Z",
    ]),
    [
      "a year past 9999 is in the future, so now",
      { offset: -9e14 },
      now.toISOString(),
    ],
    [
      "a negative year becomes the epoch",
      { timestamp: "-000100-01-01T00:00:00Z" },
      "1970-01-01T00:00:00.000Z",
    ],
  ])("timestamps: %s", ([, fields, expected]) =>
    Effect.gen(function* test() {
      const events = yield* parse({
        api_key: "phc_b",
        batch: [{ event: "x", distinct_id: "u", ...fields }],
      });
      expect(events[0]?.timestamp).toBe(expected);
    }),
  );

  it.effect("folds top-level $set and $set_once into properties", () =>
    Effect.gen(function* test() {
      const events = yield* parse({
        event: "$identify",
        properties: {
          token: "phc_a",
          distinct_id: "u",
          $set: { plan: "free" },
        },
        $set: { email: "a@example.com" },
        $set_once: { first_seen: "today" },
      });
      expect(events[0]?.properties).toMatchObject({
        $set: { plan: "free", email: "a@example.com" },
        $set_once: { first_seen: "today" },
      });
    }),
  );

  it.effect(
    "cuts a huge distinct_id to 200 code points without splitting it whole",
    () =>
      Effect.gen(function* test() {
        const events = yield* parse({
          event: "x",
          distinct_id: "é".repeat(5e6),
          properties: { token: "phc_a" },
        });
        expect(events[0]?.distinctId).toBe("é".repeat(200));
      }),
  );

  it.effect("keeps astral characters whole when cutting a distinct_id", () =>
    Effect.gen(function* test() {
      const events = yield* parse({
        event: "x",
        distinct_id: "😀".repeat(201),
        properties: { token: "phc_a" },
      });
      expect(events[0]?.distinctId).toBe("😀".repeat(200));
    }),
  );

  it.effect(
    "gives an event sent without a uuid a v4 uuid from SecureRandom",
    () =>
      Effect.gen(function* test() {
        const counting = SecureRandom.make((size) =>
          Uint8Array.from(Array.from({ length: size }).keys()),
        );
        const [event] = yield* checkCapture({
          api_key: "phc_b",
          batch: [{ event: "x", distinct_id: "u" }],
        }).pipe(
          Effect.flatMap((checked) => normalize(checked, now)),
          Effect.provideService(SecureRandom.SecureRandom, counting),
        );
        expect(event?.uuid).toBe("00010203-0405-4607-8809-0a0b0c0d0e0f");
      }),
  );
});
