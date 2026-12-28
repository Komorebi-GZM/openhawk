import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { record, values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const rowsOf = (query: string, records: readonly StreamRecord[]) =>
  runOnStandIn(query, records).pipe(Effect.map(({ rows }) => rows));

describe("round, floor and ceil give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["round(x)", 2.5, 2],
    ["round(x)", 3.5, 4],
    ["round(x)", 0.5, 0],
    ["round(x)", -2.5, -2],
    ["round(x)", 1234.6, 1235],
    ["round(x, 2)", 2.675, 2.68],
    ["round(x, 2)", 1.005, 1],
    ["round(x, 2)", 0.125, 0.12],
    ["round(x, 2)", 0.375, 0.38],
    ["round(x, 2)", 5.015, 5.01],
    ["round(x, 2)", -1.255, -1.25],
    ["round(x, -1)", 1234.5, 1230],
    ["round(x, -1)", 1235.5, 1240],
    ["ROUND(x, 1)", 1.15, 1.2],
    ["floor(x)", -2.5, -3],
    ["floor(x, 2)", 2.789, 2.78],
    ["floor(x, 2)", 0.29, 0.28],
    ["ceil(x)", -2.9, -2],
    ["ceil(x, 2)", 2.111, 2.12],
    ["round(x, 1)", undefined, null],
  ] as const)("%s of %s is %s", ([call, x, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${call} FROM (SELECT toFloat(properties.x) AS x FROM events)`,
        values("x", [x]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("leave whole numbers alone", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT round(count(), 2), floor(count()), ceil(count()) FROM events",
        values("x", [1, 2, 3]),
      );
      expect(rows).toEqual([[3, 3, 3]]);
    }),
  );
});

describe("uniqIf and countDistinctIf give ClickHouse 26.9's answers", () => {
  const RECORDS = values("x", [1, 2, 2, 3, undefined]);

  it.effect.each([
    ["uniqIf(x, x > 1)", 2],
    ["uniqExactIf(x, x > 1)", 2],
    ["countDistinctIf(x, x > 1)", 2],
    ["countDistinct(x)", 3],
    ["uniqIf(x, x > 99)", 0],
    ["uniqIf(x, null)", 0],
    ["uniqIf(x, 1)", 3],
  ] as const)("%s is %s", ([call, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${call} FROM (SELECT toInt(properties.x) AS x FROM events)`,
        RECORDS,
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});

describe("a condition can be a whole number or NULL, as in ClickHouse 27.1", () => {
  it.effect.each([
    ["countIf(2), countIf(255), countIf(0), countIf(NULL)", [2, 2, 0, 0]],
    ["uniqIf(properties.x, 2), sumIf(3, 1), avgIf(3, 2)", [2, 6, 3]],
    ["sum(if(2, 1, 0)), sum(if(NULL, 1, 5))", [2, 10]],
    ["sum(multiIf(0, 1, 2, 5, 9)), avg(1 = 1), max(abs(1 = 1))", [10, 1, 1]],
  ] as const)("%s is %j", ([columns, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${columns} FROM events`,
        values("x", ["a", "b"]),
      );
      expect(rows).toEqual([expected]);
    }),
  );
});

describe("empty and notEmpty give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["", true, false],
    ["a", false, true],
    [" ", false, true],
    [undefined, null, null],
  ] as const)("for %j", ([x, isEmpty, isNotEmpty]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT empty(properties.x), notEmpty(properties.x) FROM events",
        values("x", [x]),
      );
      expect(rows).toEqual([[isEmpty, isNotEmpty]]);
    }),
  );

  it.effect("drop a missing property from WHERE either way", () =>
    Effect.gen(function* test() {
      const counts = yield* rowsOf(
        "SELECT countIf(notEmpty(properties.x)), countIf(not notEmpty(properties.x)) FROM events",
        values("x", ["", "a", undefined]),
      );
      expect(counts).toEqual([[1, 1]]);
    }),
  );
});

describe("quantile and median give ClickHouse 26.9's answers", () => {
  const FLOATS = values("x", [4, 1.5, undefined, 100, 2.25]);
  const WHOLE = values("x", [10, 3, 1, undefined, 4, 2]);

  it.effect.each([
    ["quantile(0.5)(x)", FLOATS, 3.125],
    ["median(x)", FLOATS, 3.125],
    ["quantile(0.95)(x)", FLOATS, 85.59999999999997],
    ["quantile(0.33)(x)", FLOATS, 2.2425],
    ["quantile(0)(x)", FLOATS, 1.5],
    ["quantile(1)(x)", FLOATS, 100],
    ["quantile(0.25)(x)", WHOLE, 2],
    ["quantile(0.9)(x)", WHOLE, 7.6000000000000005],
    ["quantile(0.95)(x)", WHOLE, 8.799999999999999],
    ["quantileIf(0.5)(x, x > 2)", WHOLE, 4],
    ["medianIf(x, x > 2)", WHOLE, 4],
    ["quantileIf(0.95)(x, x > 100)", WHOLE, null],
    ["medianIf(x, null)", WHOLE, null],
    ["round(quantile(0.95)(x), 1)", FLOATS, 85.6],
    ["quantile(0.95)(x)", [], null],
  ] as const)("%s", ([call, records, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${call} FROM (SELECT toFloat(properties.x) AS x FROM events)`,
        records,
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("work per group and in HAVING and ORDER BY", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT properties.plan AS plan, quantile(0.75)(toInt(properties.x)) AS q FROM events GROUP BY plan HAVING quantile(0.75)(toInt(properties.x)) > 2 ORDER BY quantile(0.75)(toInt(properties.x)) DESC",
        [
          record(1, { plan: "a", x: 1 }),
          record(2, { plan: "a", x: 2 }),
          record(3, { plan: "b", x: 5 }),
          record(4, { plan: "b", x: 7 }),
          record(5, { plan: "c", x: 9 }),
        ],
      );
      expect(rows).toEqual([
        ["c", 9],
        ["b", 6.5],
      ]);
    }),
  );
});

describe("toBool gives ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["true", true],
    ["TRUE", true],
    ["yes", true],
    ["on", true],
    ["1", true],
    [1, true],
    [true, true],
    ["false", false],
    ["Off", false],
    ["0", false],
    [false, false],
    ["2", null],
    ["", null],
    [" true", null],
    ["true ", null],
    ["true\n", null],
    ["truefalse", null],
    [undefined, null],
  ] as const)("of the property %j is %s", ([x, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toBool(properties.x) FROM events",
        values("x", [x]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("of a number is whether it differs from zero", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toBool(toInt(properties.x)), toBool(toInt(properties.x) - 2) FROM events",
        values("x", [2]),
      );
      expect(rows).toEqual([[true, false]]);
    }),
  );
});

describe("greatest and least give ClickHouse 26.9's answers", () => {
  it.effect("skipping NULLs and comparing whole and decimal numbers", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT greatest(toInt(properties.x), 2.5), least(1, toInt(properties.x), 3), greatest('a', event), greatest(toInt(properties.none), 3), least(toInt(properties.none), 3), GREATEST(toInt(properties.none), toInt(properties.none)), least(greatest(coalesce(toInt(properties.x), 0), 0), 5) FROM events",
        values("x", [10]),
      );
      expect(rows).toEqual([[10, 1, "example", 3, 3, null, 5]]);
    }),
  );
});

describe("argMaxIf and argMinIf give ClickHouse 26.9's answers", () => {
  const RECORDS = [
    record(1, { value: "x", rank: 1, kept: true }),
    record(2, { value: "y", rank: 5, kept: false }),
    record(3, { value: "z", rank: 3, kept: true }),
    record(4, { value: "n", rank: 9 }),
    record(5, { rank: 8, kept: true }),
  ];

  it.effect("skipping rows without the condition, and NULL values", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT argMaxIf(value, rank, kept), argMinIf(value, rank, kept), argMaxIf(value, rank, rank > 99) FROM (SELECT properties.value AS value, toInt(properties.rank) AS rank, toBool(properties.kept) AS kept FROM events)",
        RECORDS,
      );
      expect(rows).toEqual([["z", "x", null]]);
    }),
  );
});

describe("properties['key'] reads what properties.key reads", () => {
  it.effect("with odd names, nesting, a table alias and GROUP BY", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT properties['odd key''s'], e.properties['cart']['size'], properties.cart['size'], properties['none'], count() FROM events AS e WHERE properties['plan'] = 'pro' GROUP BY properties['odd key''s'], e.properties['cart']['size'], properties.cart['size'], properties['none']",
        [
          record(1, { "odd key's": "a", cart: { size: 3 }, plan: "pro" }),
          record(2, { "odd key's": "b", plan: "free" }),
        ],
      );
      expect(rows).toEqual([["a", "3", "3", null, 1]]);
    }),
  );
});

describe("assumeNotNull gives ClickHouse 26.9's answers", () => {
  it.effect("turning NULL into the type's default value", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT assumeNotNull(properties.none), assumeNotNull(toInt(properties.none)), assumeNotNull(toFloat(properties.none)), assumeNotNull(toBool(properties.none)), assumeNotNull(properties.x), assumeNotNull(event) FROM events",
        values("x", ["a"]),
      );
      expect(rows).toEqual([["", 0, 0, false, "a", "example"]]);
    }),
  );
});

describe("trim gives ClickHouse 26.9's answers", () => {
  it.effect("removing spaces but not tabs or line breaks", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT trim(properties.x) FROM events ORDER BY uuid",
        values("x", ["  a b \t ", "\n a", undefined]),
      );
      expect(rows).toEqual([["a b \t"], ["\n a"], [null]]);
    }),
  );
});

describe("replaceRegexpAll and replaceRegexpOne give ClickHouse 26.9's answers", () => {
  it.effect.each([
    [
      "replaceRegexpAll(properties.x, '[0-9]+', ':id')",
      "/a/12/b/345",
      "/a/:id/b/:id",
    ],
    [
      "replaceRegexpOne(properties.x, '[0-9]+', ':id')",
      "/a/12/b/345",
      "/a/:id/b/345",
    ],
    [
      "replaceRegexpAll(properties.x, '[^a-z0-9]', '')",
      "É Goog-le_1",
      "oogle1",
    ],
    ["replaceRegexpAll(properties.x, '[^0-9]', '-')", "é1", "-1"],
    ["replaceRegexpAll(properties.x, '^x|x$', '')", "xaxbx", "axb"],
    ["replaceRegexpAll(properties.x, 'a.b', 'X')", "a\nb a-b", "X X"],
    ["replaceRegexpAll(properties.x, 'a', 'b')", undefined, null],
  ] as const)("%s of %j is %j", ([call, x, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${call} FROM events`,
        values("x", [x]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});

describe("values PostHog casts are nullable", () => {
  it.effect("so an unmatched LEFT JOIN leaves them null", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT count(r.v), count(r.b), count(r.n), count(r.f) FROM (SELECT event, 1 AS k FROM events) AS a LEFT JOIN (SELECT 2 AS k, greatest(1, NULL) AS v, toBool(1) AS b, toInt(1) AS n, toFloat(1) AS f FROM events) AS r ON a.k = r.k",
        values("x", ["1"]),
      );
      expect(rows).toEqual([[0, 0, 0, 0]]);
    }),
  );

  it.effect("and toInt of a fraction is null", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toInt64(toFloat(properties.x)), toInt64OrNull(toFloat(properties.x) - 0.5), toInt(toFloat(properties.x) * 2) FROM events",
        values("x", ["1.5"]),
      );
      expect(rows).toEqual([[null, 1, 3]]);
    }),
  );
});

describe("a regular expression's . matches a line break, as in ClickHouse 26.9", () => {
  it.effect("in match() and each operator", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT match(properties.x, 'a.b'), properties.x =~ 'a.b', properties.x !~ 'a.b', properties.x =~* 'A.B', properties.x !~* 'A.B', match(properties.x, '^b') FROM events",
        values("x", ["a\nb"]),
      );
      expect(rows).toEqual([[true, true, false, true, false, false]]);
    }),
  );
});

describe("sum of a CASE over no rows gives ClickHouse 27.1's answers", () => {
  it.effect.each([
    ["CASE WHEN event = 'signup' THEN 1 ELSE 0 END", 0],
    ["CASE event WHEN 'signup' THEN 1 WHEN 'paid' THEN 2 ELSE 0 END", 0],
    ["CASE WHEN event = 'signup' THEN 1 END", null],
    ["CASE WHEN event = 'signup' THEN toFloat(properties.x) ELSE 0 END", null],
  ] as const)("sum(%s) is %s", ([value, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT sum(${value}) FROM events WHERE event = 'none'`,
        values("x", ["1"]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});
