import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { record, values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const rowsOf = (query: string, records: readonly StreamRecord[]) =>
  runOnStandIn(query, records).pipe(Effect.map(({ rows }) => rows));

describe("toFloat and toInt read the text ClickHouse 27.1 reads", () => {
  it.effect.each([
    ["05", 5, 5],
    ["-05", -5, -5],
    ["00", 0, 0],
    ["+5", 5, 5],
    ["+05", 5, 5],
    [".5", 0.5, null],
    ["-.5", -0.5, null],
    ["5.", 5, null],
    ["1e5", 100_000, null],
    ["1E+5", 100_000, null],
    ["1.e5", 100_000, null],
    [".5e1", 5, null],
    ["05.50", 5.5, null],
    ["1.0", 1, null],
    ["00000000000000000000000005", 5, 5],
    ["99999999999999999999999", 1e23, null],
    ["", null, null],
    [" 5", null, null],
    ["5 ", null, null],
    ["5\n", null, null],
    ["+-5", null, null],
    ["-", null, null],
    [".", null, null],
    ["e5", null, null],
    ["1e", null, null],
    ["1,000", null, null],
    ["0x10", null, null],
    ["\u0665", null, null],
    ["true", null, null],
  ] as const)("%j is %s and %s", ([text, float, integer]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toFloat(properties.x), toInt(properties.x) FROM events",
        values("x", [text]),
      );
      expect(rows).toEqual([[float, integer]]);
    }),
  );

  it.effect("but toFloat reads an infinity or NaN as null", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT count(), count(toFloat(properties.x)) FROM events",
        values("x", ["1e400", "-1e400", "inf", "Infinity", "-inf", "nan"]),
      );
      expect(rows).toEqual([[6, 0]]);
    }),
  );

  it.effect("and toInt stops at the ends of Int64", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toString(toInt(properties.x)) AS n FROM events ORDER BY uuid",
        values("x", [
          "9223372036854775807",
          "+9223372036854775807",
          "09223372036854775807",
          "9223372036854775808",
          "-9223372036854775808",
          "-9223372036854775809",
          "18446744073709551621",
          "+09223372036854775808",
          "-09223372036854775809",
        ]),
      );
      expect(rows.flat()).toEqual([
        "9223372036854775807",
        "9223372036854775807",
        "9223372036854775807",
        null,
        "-9223372036854775808",
        null,
        null,
        null,
        null,
      ]);
    }),
  );
});

describe("toString prints a comparison or constant as 1 or 0 and a Bool as true or false", () => {
  it.effect.each([
    ["event = 'example'", "1"],
    ["event != 'example'", "0"],
    ["event IN ('example')", "1"],
    ["event LIKE 'ex%'", "1"],
    ["isNull(properties.x)", "0"],
    ["properties.x IS NULL", "0"],
    ["1 BETWEEN 0 AND 2", "1"],
    ["empty(event)", "0"],
    ["startsWith(event, 'ex')", "1"],
    ["match(event, '^ex')", "1"],
    ["JSONExtractBool(properties, 'flag')", "1"],
    ["JSONHas(properties, 'flag')", "1"],
    ["event = 'example' AND 1 = 1", "1"],
    ["event = 'b' OR 1 = 2", "0"],
    ["NOT event = 'example'", "0"],
    ["CASE WHEN 1 = 1 THEN event = 'example' ELSE 1 = 2 END", "1"],
    ["if(1 = 1, event = 'example', true)", "1"],
    ["ifNull(event = 'example', false)", "1"],
    ["max(event = 'example')", "1"],
    ["true = true", "1"],
    ["true", "1"],
    ["NOT true", "0"],
    ["true AND event = 'example'", "1"],
    ["event = 'b' OR false", "0"],
    ["toBool('yes')", "true"],
    ["CAST(1 AS Bool)", "true"],
    ["if(1 = 1, true, event = 'example')", "1"],
    ["CASE WHEN 1 = 1 THEN false ELSE true END", "0"],
    ["ifNull(toBool('no'), true)", "false"],
    ["nullIf(true, false)", "1"],
    ["max(true)", "1"],
    ["NOT toBool(1)", "false"],
    ["toBool(1) AND 1 = 1", "true"],
    ["properties.flag", "true"],
  ] as const)("toString(%s) is %s", ([expression, printed]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(`SELECT toString(${expression}) FROM events`, [
        record(1, { x: "a", flag: true }),
      ]);
      expect(rows).toEqual([[printed]]);
    }),
  );

  it.effect("also from a subquery and in concat", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toString(same), toString(yes), concat(same, '-', yes), same || 'x', CAST(same AS String) FROM (SELECT event = 'example' AS same, toBool(1) AS yes FROM events)",
        [record(1, {})],
      );
      expect(rows).toEqual([["1", "true", "1-true", "1x", "1"]]);
    }),
  );
});

describe("rounding down before toInt", () => {
  it.effect("keeps the whole part of an average and of a property", () =>
    Effect.gen(function* test() {
      const records = values("x", ["1.5", "2.4", "-0.5"]);
      const averages = yield* rowsOf(
        "SELECT toInt(floor(avg(toFloat(properties.x) + 1))), toInt(avg(toFloat(properties.x))) FROM events",
        records,
      );
      const each = yield* rowsOf(
        "SELECT toInt(floor(toFloat(properties.x))) FROM events ORDER BY uuid",
        records,
      );
      expect(averages).toEqual([[2, null]]);
      expect(each).toEqual([[1], [2], [-1]]);
    }),
  );
});
