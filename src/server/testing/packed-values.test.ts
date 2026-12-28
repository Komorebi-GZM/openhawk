import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { EMPTY_LAYOUT } from "../hawkql/compile/index.ts";
import { rejection } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

it.each([
  "select groupArray(1) from events limit 20000",
  "select groupArray(event) as list from events group by distinct_id order by list limit 20000",
])("a result past 10,000 rows can't have %s", (query) => {
  expect(rejection(query)).toBe("limit_too_large");
});

const EVENTS = [
  record(1, {
    place: 1,
    text: "yes",
    whole: "9007199254740993",
    rate: 1e300,
    odd: "\u{E000}\u{E001}x\u{E001}:\u{E000}\u{E000}, \u{FDD0}~",
  }),
  record(2, {
    place: 2,
    text: "Zo\u00EB: a,b~",
    whole: "-7",
    rate: 0.1,
    odd: "\u{E001}",
  }),
  record(3, { place: 3 }),
];

describe.each([
  ["R2 SQL's stand-in", runOnStandIn, true],
  ["DuckDB", runInMemory, false],
] as const)("a result past 10,000 rows on %s", (_name, run, packs) => {
  it.effect.each([
    ["properties.text = 'yes'", [true, false, false]],
    ["not (properties.text = 'yes')", [false, true, true]],
    [
      "properties.text = 'yes' or toInt(properties.place) = 2",
      [true, true, false],
    ],
    ["properties.text is null", [false, false, true]],
    ["toInt(properties.place) in (1, 3)", [true, false, true]],
    ["true", [true, true, true]],
    [
      "if(properties.text is null, null, properties.place = '1')",
      [true, false, null],
    ],
    ["if(properties.text = 'yes', true, false)", [true, false, false]],
    ["if(properties.text = 'yes', 5, 6)", [5, 6, 6]],
    ["properties.text", ["yes", "Zoë: a,b~", null]],
    ["toInt(properties.whole)", ["9007199254740993", -7, null]],
    ["toFloat(properties.rate)", [1e300, 0.1, null]],
    [
      "toString(toDateTime('2026-12-01 10:00:00', 'America/Los_Angeles'))",
      Array.from({ length: 3 }, () => "2026-12-01 10:00:00.000000"),
    ],
    [
      "toString(toDateTime('2026-12-01 10:00:00', 'UTC'))",
      Array.from({ length: 3 }, () => "2026-12-01 10:00:00.000000"),
    ],
    [
      "toString(toDateTime('2026-12-01 10:00:00'))",
      Array.from({ length: 3 }, () => "2026-12-01 10:00:00"),
    ],
  ] as const)("keeps %s", ([value, expected]) =>
    Effect.gen(function* test() {
      for (const query of [
        `select ${value} as value, toInt(properties.place) as place from events order by place limit 20000`,
        `select value, place from (select ${value} as value, toInt(properties.place) as place from events) order by place limit 20000`,
        `select max(value) as value, place from (select ${value} as value, toInt(properties.place) as place from events) group by place order by place limit 20000`,
      ]) {
        const { compiled, rows } = yield* run(query, EVENTS);
        expect(compiled.pack !== undefined).toBe(packs);
        expect(rows.map(([first]) => first)).toEqual(expected);
      }
    }),
  );

  it.effect.each([
    ["groupArray(properties.text)", [["yes"], ["Zo\u00EB: a,b~"], []]],
    ["[event, '']", Array.from({ length: 3 }, () => ["example", ""])],
    ["groupArray('')", Array.from({ length: 3 }, () => [""])],
    [
      "groupArray(properties.odd)",
      [
        ["\u{E000}\u{E001}x\u{E001}:\u{E000}\u{E000}, \u{FDD0}~"],
        ["\u{E001}"],
        [],
      ],
    ],
    [
      "[event, '\u{E000}', '\u{E001}\u{E000}', '']",
      Array.from({ length: 3 }, () => [
        "example",
        "\u{E000}",
        "\u{E001}\u{E000}",
        "",
      ]),
    ],
  ] as const)("keeps the list %s", ([value, expected]) =>
    Effect.gen(function* test() {
      const { compiled, rows } = yield* run(
        `select ${value} as list, distinct_id, event from events group by distinct_id, event order by distinct_id limit 20000`,
        EVENTS,
      );
      expect(compiled.pack !== undefined).toBe(packs);
      expect(
        rows.map(([list]): unknown =>
          typeof list === "string" ? JSON.parse(list) : list,
        ),
      ).toEqual(expected);
    }),
  );

  it.effect("keeps the rows of a join", () =>
    Effect.gen(function* test() {
      const { compiled, rows } = yield* run(
        "select a.distinct_id as one, b.event from events a join events b on a.uuid = b.uuid order by one limit 20000",
        EVENTS,
      );
      expect(compiled.pack !== undefined).toBe(packs);
      expect(rows).toEqual([
        ["d1", "example"],
        ["d2", "example"],
        ["d3", "example"],
      ]);
    }),
  );

  it.effect.each([
    [
      "properties.due",
      ["2026-12-15T10:20:30.5Z", "2026-12-14T00:00:00Z", null],
    ],
    ["toDate(properties.due)", ["2026-12-15", "2026-12-14", null]],
    ["toDate(timestamp) = toDate(timestamp)", [true, true, true]],
  ] as const)("keeps %s of a property with dates", ([value, expected]) =>
    Effect.gen(function* test() {
      const env = {
        layout: {
          ...EMPTY_LAYOUT,
          propertyTypes: new Map([["due", "DateTime"] as const]),
        },
      };
      const sent = ["2026-12-15T10:20:30.5Z", "Dec 14, 2026", "soon"].map(
        (due, index) => record(index + 1, { due }),
      );
      const { compiled, rows } = yield* run(
        `select ${value} as value from events order by value desc limit 20000`,
        sent,
        { env },
      );
      expect(compiled.pack !== undefined).toBe(packs);
      expect(
        rows.map(([first]) =>
          typeof first === "string"
            ? first.replace(/\.?0+Z$/u, "Z").replace(/(?<=:\d)Z$/u, "0Z")
            : first,
        ),
      ).toEqual(expected);
    }),
  );
});
