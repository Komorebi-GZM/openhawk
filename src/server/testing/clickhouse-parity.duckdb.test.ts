import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { QueryRefused } from "../storage/event-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const withProperties = (index: number, properties: unknown) => ({
  project_id: STAND_IN_PROJECT,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: "click",
  distinct_id: "d1",
  properties: JSON.stringify(properties),
  timestamp: "2026-12-15T11:00:00.000000Z",
  received_at: "2026-12-15T11:00:00.000000Z",
  kind: "event" as const,
  session_id: null,
  request_index: index,
});

const rowsOf = (query: string, ...documents: readonly unknown[]) =>
  Effect.map(
    runInMemory(
      query,
      documents.map((document, index) => withProperties(index, document)),
    ),
    ({ rows }) => rows,
  );

describe("DuckDB answers as ClickHouse 25.8 did", () => {
  it.effect.each([
    ["٣", String.raw`\d`, false],
    ["é", String.raw`\w`, false],
    ["é", String.raw`\W`, true],
    ["a\u00A0b", String.raw`\s`, false],
    ["éa", String.raw`\ba`, true],
    ["東京", String.raw`\p{Han}`, true],
    ["É", String.raw`\p{Lu}`, true],
    ["b", "[a&&b]", true],
    ["\u212A", "(?i)k", true],
    ["a\nb", "a.b", true],
  ] as const)("%j against %s is %s", ([text, pattern, expected]) =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf(
          "select match(properties.text, properties.pattern) from events",
          { text, pattern },
        ),
      ).toEqual([[expected]]);
    }),
  );

  it.effect.each([
    [1e21, "1e21"],
    [-1.5e300, "-1.5e300"],
    [1e-7, "1e-7"],
    ["1e+21", "1e+21"],
    [{ total: 1e21, items: [1.5, "é"] }, '{"total":1e21,"items":[1.5,"é"]}'],
    [[1e21, "x"], '[1e21,"x"]'],
  ] as const)("the property %j reads as %s", ([value, expected]) =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf("select properties.x from events", { x: value }),
      ).toEqual([[expected]]);
    }),
  );

  it.effect("array elements holding large numbers are read", () =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf(
          "select arrayJoin(JSONExtractArrayRaw(properties, 'items')) as item from events order by item",
          { items: [1e21, "1e+21", 2] },
        ),
      ).toEqual([['"1e+21"'], ["1e21"], ["2"]]);
    }),
  );
});

describe("a value HawkQL can't take", () => {
  it.effect.each([
    [
      "select arrayJoin(JSONExtractArrayRaw(properties, 'items')) from events",
      "HawkQL arrayJoin() takes arrays of at most 100 elements; this query reads a longer one.",
    ],
    [
      "select toStartOfDay(toTimeZone(timestamp - interval 30 year, 'Europe/London')) from events",
      "HawkQL converts to Europe/London only between",
    ],
  ] as const)("%s says why", ([query, reason]) =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        rowsOf(query, { items: Array.from({ length: 101 }, () => 1) }),
      );
      expect(failure).toBeInstanceOf(QueryRefused);
      expect(failure).toHaveProperty(
        "message",
        expect.stringContaining(reason),
      );
    }),
  );
});

describe("a number ClickHouse can't hold", () => {
  it.effect("stays readable, with the rest of its event", () =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf("select properties.x, properties.plan from events", {
          x: 1e20,
          plan: 7,
        }),
      ).toEqual([["100000000000000000000", "7"]]);
    }),
  );
});

describe("JSONExtractInt and JSONExtractFloat read a number written as text", () => {
  it.effect.each([
    ["4", 4, 4],
    ["-3", -3, -3],
    ["+4", 4, 4],
    ["05", 5, 5],
    [".5", 0, 0.5],
    ["9223372036854775808", 0, 9_223_372_036_854_775_808],
    [" 4", 0, 0],
    ["4 ", 0, 0],
    ["1_000", 0, 0],
    ["0x10", 0, 0],
    ["4x", 0, 0],
    ["", 0, 0],
    [4, 4, 4],
    [2000, 2000, 2000],
    [1e20, 0, 1e20],
    [true, 0, 0],
    [null, 0, 0],
    [[4], 0, 0],
  ] as const)("%j is %s and %s", ([size, integer, float]) =>
    Effect.gen(function* () {
      const rows = yield* rowsOf(
        "select JSONExtractInt(properties, 'size'), JSONExtractFloat(properties, 'size') from events",
        { size },
      );
      expect(rows).toEqual([[integer, float]]);
    }),
  );
});

it.effect(
  "JSONExtractInt reads a whole number written with a decimal point",
  () =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf(
          "select JSONExtractInt('{\"size\":4.0}', 'size') from events",
          {},
        ),
      ).toEqual([[4]]);
    }),
);

describe("HawkQL answers as PostHog did on ClickHouse", () => {
  it.effect("0/0 is neither smaller nor larger than a number", () =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf(
          "select 0/0 < 1, 0/0 <= 1, 0/0 > 1, 0/0 >= 1, 0/0 = 1, 0/0 != 1, 0/0 between 0 and 1, not (0/0 > 1) from events",
          {},
        ),
      ).toEqual([[false, false, false, false, false, true, false, true]]);
    }),
  );

  it.effect("a sum of 0/0 is neither smaller nor larger than a number", () =>
    Effect.gen(function* () {
      for (const sum of ["sum(0/0)", "sumIf(0/0, true)", "round(sum(0/0))"]) {
        expect(
          yield* rowsOf(`select ${sum} > 1, ${sum} < 1 from events`, {}),
          sum,
        ).toEqual([[false, false]]);
        expect(
          yield* rowsOf(`select count() from events having ${sum} > 1`, {}),
          sum,
        ).toEqual([]);
      }
    }),
  );

  it.effect.each([
    ["a.rate > b.least", 1],
    ["a.rate >= b.least", 1],
    ["b.least < a.rate", 1],
    ["a.rate < b.least", 0],
    ["a.rate between b.least and 9", 1],
    ["a.rate != b.least", 2],
  ] as const)("a join on %s leaves out 0/0", ([test, matches]) =>
    Effect.gen(function* () {
      expect(
        yield* rowsOf(
          `select count() from (select event as e, toFloat(properties.clicks) / toFloat(properties.views) as rate from events) a join (select distinct event as e, 1 as least from events) b on a.e = b.e and ${test}`,
          { clicks: 4, views: 2 },
          { clicks: 0, views: 0 },
        ),
      ).toEqual([[matches]]);
    }),
  );

  it.effect.each([
    ["> 0.1", [[0.25]]],
    ["< 0.5", [[0.25]]],
    ["between 0 and 9", [[0.25]]],
  ] as const)("a rate %s leaves out 0/0", ([test, expected]) =>
    Effect.gen(function* () {
      const views = [
        { page: "a", clicks: 1, views: 4 },
        { page: "b", clicks: 0, views: 0 },
      ];
      expect(
        yield* rowsOf(
          `select round(sum(toFloat(properties.clicks)) / sum(toFloat(properties.views)), 2) as rate from events group by properties.page having rate ${test}`,
          ...views,
        ),
      ).toEqual(expected);
      expect(
        yield* rowsOf(
          `select rate from (select toFloat(properties.clicks) / toFloat(properties.views) as rate from events) where rate ${test}`,
          ...views,
        ),
      ).toEqual(expected);
    }),
  );

  it.effect("JSONExtract… inside a missing property is null", () =>
    Effect.gen(function* () {
      const orders = [
        { cart: { total: 30, coupon: "A", gift: true } },
        { cart: { total: 10 } },
        {},
        { cart: null },
      ];
      expect(
        yield* rowsOf(
          "select JSONExtractFloat(properties.cart, 'total'), JSONExtractInt(properties.cart, 'total'), JSONExtractString(properties.cart, 'coupon'), JSONExtractBool(properties.cart, 'gift') from events order by uuid",
          ...orders,
        ),
      ).toEqual([
        [30, 30, "A", true],
        [10, 10, "", false],
        [null, null, null, null],
        [null, null, null, null],
      ]);
      expect(
        yield* rowsOf(
          "select avg(JSONExtractFloat(properties.cart, 'total')), count(JSONExtractInt(properties.cart, 'total')), countIf(JSONExtractInt(properties.cart, 'total') < 20), countIf(JSONExtractString(properties.cart, 'coupon') = '') from events",
          ...orders,
        ),
      ).toEqual([[20, 2, 1, 1]]);
    }),
  );
});
