import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { record, values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

describe("text functions give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["substring(x, 2, 2)", "héllo", "é"],
    ["SUBSTRING(x, 1, 3)", "héllo", "hé"],
    ["substring(x, 1, 5)", "🎉!", "🎉!"],
    ["substring(x, 1, 0)", "abc", ""],
    ["substring(x, 4, 2)", "abc", ""],
    ["substring(x, 2, 9)", "abc", "bc"],
    ["substring(x, 1, 2)", undefined, null],
    ["left(x, 2)", "héllo", "hé"],
    ["left(x, 9)", "hi", "hi"],
    ["left(x, 0)", "hello", ""],
    ["left(x, 1)", undefined, null],
    ["right(x, 2)", "héllo", "lo"],
    ["right(x, 0)", "hello", ""],
    ["position(x, 'bar')", "café bar", 7],
    ["position(x, 'c')", "abcabc", 3],
    ["position(x, 'b')", "ABC", 0],
    ["position(x, '')", "a", 1],
    ["position(x, 'a')", undefined, null],
    ["position('bar', x)", "r", 3],
  ] as const)("%s of %j is %j", ([call, x, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT ${call} FROM (SELECT properties.x AS x FROM events)`,
        values("x", [x]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect.each([
    ["substring(x, 1, 2)", "héllo", "h"],
    ["substring(x, 2, 3)", "€5", "5"],
    ["substring(x, 2, 3)", "a🎉", ""],
  ] as const)(
    "%s of %j leaves out a character cut in half",
    ([call, x, expected]) =>
      Effect.gen(function* test() {
        const { rows } = yield* runOnStandIn(
          `SELECT ${call} FROM (SELECT properties.x AS x FROM events)`,
          values("x", [x]),
        );
        expect(rows).toEqual([[expected]]);
      }),
  );
});

describe("number, date and JSON functions give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["intDiv(x, 2)", 7, 3],
    ["intDiv(x, 4)", -9, -2],
    ["intDiv(x, 3)", 0, 0],
    ["intDiv(x, 2)", undefined, null],
    ["toHour(fromUnixTimestamp(x))", 1_700_000_000, 22],
    ["toYear(fromUnixTimestamp(x))", 1_700_000_000, 2023],
    ["toUnixTimestamp(fromUnixTimestamp(x))", -1, 0],
    ["toUnixTimestamp(fromUnixTimestamp(x))", 1_700_000_000_000, 4_294_967_295],
    ["toUnixTimestamp(fromUnixTimestamp(x))", undefined, null],
  ] as const)("%s of %s is %s", ([call, x, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT ${call} FROM (SELECT toInt(properties.x) AS x FROM events)`,
        values("x", [x]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("intDiv keeps row numbers whole", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT distinct_id, intDiv(row_number() OVER (ORDER BY distinct_id), 2) FROM events ORDER BY distinct_id",
        values("x", [1, 2, 3]),
      );
      expect(rows).toEqual([
        ["d1", 0],
        ["d2", 1],
        ["d3", 1],
      ]);
    }),
  );

  it.effect("finds a key in JSON, even when its value is null", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT JSONHas(properties, 'plan', 'size'), JSONHas(properties, 'plan', 'cost'), JSONHas(properties, 'none'), JSONHas(properties, 'd.e'), JSONHas(properties, 'd'), JSONHas(properties.missing, 'a'), JSONHas(event, 'a') FROM events",
        [record(1, { plan: { size: 0 }, none: null, "d.e": 1 })],
      );
      expect(rows).toEqual([[true, false, true, true, false, null, false]]);
    }),
  );

  it.effect("anyIf picks a value that matches", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT anyIf(x, x = 2), anyIf(x, x > 99), anyIf(x, 0) FROM (SELECT toInt(properties.x) AS x FROM events)",
        values("x", [1, 2, undefined]),
      );
      expect(rows).toEqual([[2, null, null]]);
    }),
  );
});

describe("lag and lead give ClickHouse 26.9's rows", () => {
  const WHOLE = "ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING";
  const NUMBERS = "assumeNotNull(toInt(properties.item))";
  const MAYBE = "toInt(properties.item)";

  it.effect.each([
    [NUMBERS, "lagInFrame(x) OVER (ORDER BY n)", [0, 10, 20, 30]],
    [NUMBERS, "lagInFrame(x, 2) OVER (ORDER BY n)", [0, 0, 10, 20]],
    [
      NUMBERS,
      "lagInFrame(CASE WHEN x > 10 THEN x ELSE 0 END) OVER (ORDER BY n)",
      [0, 0, 20, 30],
    ],
    [
      NUMBERS,
      "lagInFrame(CASE WHEN x > 10 THEN x END) OVER (ORDER BY n)",
      [null, null, 20, 30],
    ],
    [NUMBERS, "lagInFrame(x, 1, -1) OVER (ORDER BY n)", [-1, 10, 20, 30]],
    [NUMBERS, "lagInFrame(x, 0) OVER (ORDER BY n)", [10, 20, 30, 40]],
    [NUMBERS, `leadInFrame(x) OVER (ORDER BY n ${WHOLE})`, [20, 30, 40, 0]],
    [NUMBERS, "lag(x) OVER (ORDER BY n)", [null, 10, 20, 30]],
    [NUMBERS, "lead(x) OVER (ORDER BY n)", [20, 30, 40, null]],
    [
      MAYBE,
      "lagInFrame(x) OVER (ORDER BY n)",
      [null, 10, null, 30],
      [10, undefined, 30, 40],
    ],
    [
      MAYBE,
      "lagInFrame(x, 1, 7) OVER (ORDER BY n)",
      [7, 10, null, 30],
      [10, undefined, 30, 40],
    ],
    [
      MAYBE,
      "lagInFrame(x) OVER (PARTITION BY n % 2 ORDER BY n)",
      [null, null, 10, null],
      [10, undefined, 30, 40],
    ],
    [
      MAYBE,
      `leadInFrame(x, 2, 7) OVER (ORDER BY n ${WHOLE})`,
      [30, 40, 7, 7],
      [10, undefined, 30, 40],
    ],
  ] as const)("%s: %s", ([x, call, expected, given = [10, 20, 30, 40]]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT n, ${call} FROM (SELECT assumeNotNull(toInt(properties.at)) AS n, ${x} AS x FROM events) ORDER BY n`,
        given.map((value, index) =>
          record(
            index + 1,
            value === undefined ? { at: index } : { at: index, item: value },
          ),
        ),
      );
      expect(rows).toEqual(expected.map((value, index) => [index, value]));
    }),
  );

  it.effect("read a row number from a subquery", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT place, lagInFrame(place) OVER (ORDER BY place) FROM (SELECT row_number() OVER (ORDER BY distinct_id) AS place FROM events) ORDER BY place",
        values("x", [1, 2, 3]),
      );
      expect(rows).toEqual([
        [1, 0],
        [2, 1],
        [3, 2],
      ]);
    }),
  );

  it.effect("start a time at 1970 when no row comes before", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT toUnixTimestamp(lagInFrame(timestamp) OVER (ORDER BY timestamp)) FROM events ORDER BY timestamp",
        [
          record(1, {}, { timestamp: "2026-12-15T11:00:00.000000Z" }),
          record(2, {}, { timestamp: "2026-12-15T12:00:00.000000Z" }),
        ],
      );
      expect(rows).toEqual([[0], [1_797_332_400]]);
    }),
  );
});
