import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { PropertyType } from "../../property-types/property-types.ts";
import { EMPTY_LAYOUT } from "../hawkql/compile/index.ts";
import { rejection } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [
  { name: "a", size: 9, paid: true, text: "9" },
  { name: "b", size: 10, paid: false, text: "10" },
  { name: "c", size: 100, paid: "true", text: "100" },
  { name: "d", size: "9", paid: "abc", text: "abc" },
  { name: "e", size: "abc", paid: 1 },
  { name: "f", size: null, paid: "TRUE" },
  { name: "g" },
  { name: "h", size: 9.5, paid: "false" },
  { name: "i", size: true, paid: null },
].map((properties, index) => record(index + 1, properties));

const propertyTypes = new Map<string, PropertyType>([
  ["size", "Numeric"],
  ["paid", "Boolean"],
  ["name", "String"],
  ["text", "String"],
]);
const env = { layout: { ...EMPTY_LAYOUT, propertyTypes } };

const ENGINES = [
  ["R2 SQL's stand-in", runOnStandIn],
  ["DuckDB", runInMemory],
] as const;

const IS_NULL = [null, null, null, null];

describe.each(ENGINES)("typed properties on %s", (_name, run) => {
  const answer = (query: string) =>
    Effect.gen(function* () {
      return (yield* run(query, EVENTS, { env })).rows;
    });

  it.effect.each([
    ["properties.size", [9, 10, 100, 9, null, null, null, 9.5, null]],
    ["properties['size']", [9, 10, 100, 9, null, null, null, 9.5, null]],
    [
      "properties.paid",
      [true, false, true, null, null, null, null, false, null],
    ],
    [
      "toString(properties.size)",
      ["9", "10", "100", "9", null, null, null, "9.5", null],
    ],
    ["toFloat(properties.size)", [9, 10, 100, 9, null, null, null, 9.5, null]],
    ["toInt(properties.size)", [9, 10, 100, 9, null, null, null, null, null]],
    ["toInt(properties.paid)", [1, 0, 1, null, null, null, null, 0, null]],
    ["ifNull(properties.size, 0)", [9, 10, 100, 9, 0, 0, 0, 9.5, 0]],
    [
      "nullIf(properties.size, '9')",
      [null, 10, 100, null, null, null, null, 9.5, null],
    ],
    [
      "JSONExtractString(properties, 'size')",
      ["9", "10", "100", "9", "abc", "", "", "9.5", "true"],
    ],
    [
      "nullIf(JSONExtractString(properties, 'size'), '')",
      ["9", "10", "100", "9", "abc", null, null, "9.5", "true"],
    ],
    [
      "if(properties.size > 9, properties.size, 0)",
      [0, 10, 100, 0, 0, 0, 0, 9.5, 0],
    ],
    [
      "case properties.size when '9' then 1 else 0 end",
      [1, 0, 0, 1, 0, 0, 0, 0, 0],
    ],
  ] as const)("%s", ([value, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* answer(
        `select ${value} from events order by properties.name`,
      );
      expect(rows.flat()).toEqual(expected);
    }),
  );

  it.effect.each([
    ["asc", [9, 9, 9.5, 10, 100, ...IS_NULL]],
    ["desc", [100, 10, 9.5, 9, 9, ...IS_NULL]],
  ] as const)("order by a number %s", ([direction, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* answer(
        `select properties.size from events order by properties.size ${direction}`,
      );
      expect(rows.flat()).toEqual(expected);
    }),
  );

  it.effect("max, min, sum, avg, count and uniq of a number", () =>
    Effect.gen(function* test() {
      const all =
        "select max(properties.size), min(properties.size), sum(properties.size), avg(properties.size), count(properties.size), uniq(properties.size) from events";
      expect(yield* answer(all)).toEqual([[100, 9, 137.5, 27.5, 5, 4]]);
      expect(yield* answer(`${all} where event = 'none'`)).toEqual([
        [null, null, null, null, 0, 0],
      ]);
      expect(
        yield* answer(
          "with t as (select properties.size as x from events) select max(x), sum(x) from t",
        ),
      ).toEqual([[100, 137.5]]);
    }),
  );

  it.effect.each([
    ["properties.size > 9", 3],
    ["properties.size > '9'", 3],
    ["properties.size = 9", 2],
    ["properties.size = '9.0'", 2],
    ["'9' = properties.size", 2],
    ["properties.size != 9", 7],
    ["properties.size in ('9', 10)", 3],
    ["properties.size in (9, null)", 6],
    ["properties.size not in (9)", 7],
    ["properties.size between '9' and '10'", 4],
    ["properties.size is null", 4],
    ["properties.size", 5],
    ["not properties.size", 0],
    ["properties.size in (select toFloat(properties.text) from events)", 8],
    ["properties.paid = true", 2],
    ["properties.paid = 'TRUE'", 2],
    ["properties.paid = '1'", 2],
    ["properties.paid = 1", 2],
    ["properties.paid != true", 7],
    ["properties.paid in ('true', 'false')", 4],
    ["properties.paid", 2],
  ] as const)("%s finds %i", ([condition, expected]) =>
    Effect.gen(function* test() {
      expect(
        yield* answer(`select count() from events where ${condition}`),
      ).toEqual([[expected]]);
    }),
  );

  it.effect.each([
    ["properties.paid", "true", 2],
    ["toInt(properties.paid)", "1", 7],
    ["toFloat(properties.paid)", "1", 7],
    ["toInt(properties.size)", "9", 7],
    ["toFloat(properties.size)", "9", 7],
    ["toString(properties.size)", "'9'", 7],
  ] as const)("%s != %s through a WITH finds %i", ([value, other, expected]) =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          `with t as (select ${value} as x from events) select count() from t where x != ${other}`,
        ),
      ).toEqual([[expected]]);
    }),
  );

  it.effect.each([
    ["select max(x) from (select properties.size as x from events)", 100],
    ["select max(e.properties.size) from events e", 100],
    ["select max(events.properties.size) from events", 100],
    [
      "select max(b.properties.size) from events a join events b on a.uuid = b.uuid",
      100,
    ],
    [
      "select max(t.properties.size) from (select properties from events) t",
      "true",
    ],
    ['select max(properties."size") from events', 100],
    ["select max(properties.`size`) from events", 100],
    ["select max(properties.Size) from events", null],
    ["select max(properties.size.deep) from events", null],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      expect(yield* answer(query)).toEqual([[expected]]);
    }),
  );

  it.effect("sessions read the stored text, whatever type a name has", () =>
    Effect.gen(function* test() {
      const session = "01a27925-0900-7000-8000-000000000001";
      const { rows } = yield* run(
        "select $entry_current_url, count(properties.$current_url) from sessions, events group by 1",
        [
          record(
            1,
            { $current_url: "https://a.test/" },
            { event: "$pageview", session_id: session },
          ),
        ],
        {
          env: {
            layout: {
              ...EMPTY_LAYOUT,
              propertyTypes: new Map([["$current_url", "Numeric"]]),
            },
          },
        },
      );
      expect(rows).toEqual([["https://a.test/", 0]]);
    }),
  );
});

describe("typed properties in the wrong place", () => {
  it.each([
    "properties.size = 'abc'",
    "properties.size = ''",
    "properties.size in ('9', 'abc')",
    "properties.size = properties.text",
    "properties.size in (select properties.text from events)",
    "properties.size like '9%'",
    "properties.size =~ '9'",
    "lower(properties.size) = '9'",
    "empty(properties.size)",
    "properties.paid = 'abc'",
    "properties.paid like 't%'",
    "properties.paid = properties.text",
    "ifNull(properties.size, 'none') = 'none'",
    "case properties.size when properties.text then 1 else 0 end = 1",
    "toDate(properties.size) = today()",
  ])("%s is refused", (condition) => {
    expect(
      rejection(`select count() from events where ${condition}`, env),
    ).toBe("type_mismatch");
  });
  it.each([
    "select countIf(properties.size) from events",
    "select sumIf(1, properties.size) from events",
    "select if(properties.size, 1, 2) from events",
    "select ifNull(properties.size, properties.text) from events",
  ])("%s is refused", (query) => {
    expect(rejection(query, env)).toBe("type_mismatch");
  });
});
