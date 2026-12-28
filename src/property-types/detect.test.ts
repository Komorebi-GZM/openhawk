import { describe, expect, it } from "@effect/vitest";

import { detectType, typeNotes } from "./detect.ts";

const NOW = Date.parse("2026-12-23T00:00:00.000Z");
const RECENT = Math.floor(NOW / 1000);

describe("detectType", () => {
  it.each([
    ["price", 9, "Numeric"],
    ["price", 9.5, "Numeric"],
    ["price", "9", "String"],
    ["paid", true, "Boolean"],
    ["paid", " true ", "Boolean"],
    ["paid", "FALSE", "Boolean"],
    ["paid", "True", "String"],
    ["seen", "2026-12-23", "DateTime"],
    ["seen", "23/12/2026", "DateTime"],
    ["seen", "2026-12-23 10:11:12.5", "DateTime"],
    ["seen", "2026-12-23T10:11:12+01:00", "DateTime"],
    ["seen", "Wed, 23 Dec 2026 10:11:12 GMT", "DateTime"],
    ["seen", "2026-12-23 at noon", "String"],
    ["seen", "2026-99-99T99:99:99Z", "String"],
    ["seen", "2026-12-23t10:11:12z", "DateTime"],
    ["seen", "2026-02-30t10:11:12z", "String"],
    ["seen", "2026-12-23t10:11:60z", "DateTime"],
    ["seen", "2026-12-23t24:00:00z", "String"],
    ["seen", "2026-12-23t10:11:12+23:59", "DateTime"],
    ["seen", "2026-12-23t10:11:12+24:00", "String"],
    ["seen", "2026-19-39", "DateTime"],
    ["seen", "2026-39-19", "String"],
    ["seen", "Thu, 23 Dec 2026 10:11:12 GMT", "String"],
    ["seen", "23 Dec 2026 10:11 GMT", "DateTime"],
    ["seen", "31 Nov 2026 10:11 GMT", "String"],
    ["seen", "29 Feb 2024 10:11 GMT", "DateTime"],
    ["seen", "29 Feb 2026 10:11 GMT", "String"],
    ["seen", "1 jan 26 10:11 +0100", "DateTime"],
    ["seen", "Fri,31 Dec 99 23:59:60 -0800 (PST)", "DateTime"],
    ["seen", "23 Dec 2026 25:11 GMT", "String"],
    ["seen", "23 Dec 2026 10:11 +2400", "String"],
    ["seen", "23 Dec 2026 10:11 +0160", "String"],
    ["seen", "23 Dec 2026 10:11 pdt", "DateTime"],
    ["seen", "23 Dec 2026 10:11 K", "DateTime"],
    ["seen", "23 Dec 2026 10:11 J", "String"],
    ["seen", "23 Dec 2026 10:11 UTC", "String"],
    ["seen", "23 Dec 2026 10:11 CET", "String"],
    ["seen", "12 Dec 2026 10:11 pm", "String"],
    ["seen", "23 Foo 2026 10:11 GMT", "String"],
    ["created_at", RECENT, "DateTime"],
    ["load_time", 1200, "Numeric"],
    ["load_time", RECENT + 0.5, "Numeric"],
    ["order", RECENT, "Numeric"],
    ["utm_source", 9, "String"],
    ["$feature/new", true, "String"],
    ["$survey_response_1", 9, "String"],
    ["x", null, undefined],
    ["x", [1], undefined],
    ["x", { size: 1 }, undefined],
  ] as const)("%s = %j is %s", (name, value, type) => {
    expect(detectType(name, value, NOW)).toBe(type);
  });
});

const typesOf = (
  ...events: readonly {
    readonly event?: string;
    readonly properties: Readonly<Record<string, unknown>>;
  }[]
) => {
  const notes = typeNotes();
  return Object.fromEntries(
    events
      .flatMap(({ event = "click", properties }) =>
        notes({ event, properties, receivedMs: NOW }),
      )
      .toReversed(),
  );
};

const named = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_value, index) => [`p${index}`, index]),
  );

describe("typeNotes", () => {
  it("keeps the first type, and waits for a value that has one", () => {
    expect(
      typesOf(
        { properties: { late: null, size: 1 } },
        { properties: { late: 2, size: "x" } },
      ),
    ).toEqual({ late: "Numeric", size: "Numeric" });
  });

  it("leaves out people, groups and names over 200 bytes", () => {
    expect(
      typesOf(
        {
          properties: {
            $set: { size: 1 },
            $group_0: "x",
            $groups: {},
            size: 1,
          },
        },
        { event: "$groupidentify", properties: { size: 1 } },
        { event: "$$plugin_metrics", properties: { size: 1 } },
        {
          properties: {
            ["d".repeat(200)]: 1,
            ["e".repeat(201)]: 1,
            ["é".repeat(101)]: 1,
          },
        },
      ),
    ).toEqual({ size: "Numeric", ["d".repeat(200)]: "Numeric" });
  });

  it.each([
    ["66 letters", "d".repeat(66), true],
    ["67 letters", "d".repeat(67), true],
    ["66 letters of three bytes", "\u20AC".repeat(66), true],
    ["67 letters of three bytes", "\u20AC".repeat(67), false],
    ["50 surrogate pairs", "\u{1F600}".repeat(50), true],
    ["50 surrogate pairs and a letter", `${"\u{1F600}".repeat(50)}d`, false],
    ["66 halves of a pair", "\uD83D".repeat(66), true],
    ["67 halves of a pair", "\uD83D".repeat(67), false],
  ])("counts the bytes of a name with %s", (_what, name, kept) => {
    expect(Object.keys(typesOf({ properties: { [name]: 1 } }))).toHaveLength(
      kept ? 1 : 0,
    );
  });

  it.each([
    ["200 letters", "d".repeat(200), true],
    ["100 letters of two bytes", "é".repeat(100), true],
    ["101 letters of two bytes", "é".repeat(101), false],
    ["200 letters of three bytes", "€".repeat(200), false],
  ])("counts the bytes of an event's name with %s", (_what, event, kept) => {
    expect(typesOf({ event, properties: { size: 1 } })).toEqual(
      kept ? { size: "Numeric" } : {},
    );
  });

  it("leaves out an event with more than 10,000 updates", () => {
    expect(Object.keys(typesOf({ properties: named(4999) }))).toHaveLength(
      4999,
    );
    expect(typesOf({ properties: named(5000) })).toEqual({});
  });

  it("stores a name that both databases accept", () => {
    expect(typesOf({ properties: { "a\u0000b": 1, "c\uD800": 1 } })).toEqual({
      "a\uFFFDb": "Numeric",
      "c\uFFFD": "Numeric",
    });
  });
});
