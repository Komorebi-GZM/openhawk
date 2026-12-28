import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const AT_NINE: readonly StreamRecord[] = [
  {
    project_id: STAND_IN_PROJECT,
    uuid: "0193f6d2-7c1e-7000-8000-000000000901",
    event: "$pageview",
    distinct_id: "jo",
    properties: "{}",
    timestamp: "2026-03-01T09:00:00.000Z",
    received_at: "2026-03-01T09:00:00.000Z",
    kind: "event",
    session_id: null,
    request_index: 0,
  },
];

const counted = (where: string) =>
  runOnStandIn(`SELECT count() FROM events WHERE ${where}`, AT_NINE).pipe(
    Effect.map(({ rows }) => rows),
  );

const refusal = (query: string) => Effect.flip(runOnStandIn(query, AT_NINE));

const parseError = (literal: string, reason: string) =>
  `Error parsing timestamp from '${literal}': ${reason}`;

describe("an impossible date in one branch of a UNION", () => {
  it.effect("is refused, as Basin does", () =>
    Effect.gen(function* test() {
      const refused = yield* refusal(
        `SELECT 'odd' AS k, count() AS n FROM events WHERE timestamp >= '2026-02-30'
         UNION ALL
         SELECT 'all', count() FROM events`,
      );
      expect(refused).toMatchObject({ status: 400 });
      expect(refused.message).toContain(
        parseError("2026-02-30", "error parsing date"),
      );
    }),
  );
});

describe("a time literal compared with timestamp is read as Basin reads it", () => {
  it.effect.each([
    [
      "timestamp >= '2026-02-30'",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "timestamp >= '2026-02-29'",
      parseError("2026-02-29", "error parsing date"),
    ],
    [
      "timestamp >= '2026-04-31'",
      parseError("2026-04-31", "error parsing date"),
    ],
    [
      "timestamp >= '2026-13-01'",
      parseError("2026-13-01", "error parsing date"),
    ],
    [
      "timestamp >= '2026-00-10'",
      parseError("2026-00-10", "error parsing date"),
    ],
    [
      "timestamp > '2026/03/01'",
      parseError("2026/03/01", "error parsing date"),
    ],
    [
      "timestamp > ' 2026-03-01'",
      parseError(" 2026-03-01", "error parsing date"),
    ],
    [
      "timestamp >= '2026-03-01 24:00:00'",
      parseError("2026-03-01 24:00:00", "error parsing time"),
    ],
    [
      "timestamp >= '2026-03-01 23:60:00'",
      parseError("2026-03-01 23:60:00", "error parsing time"),
    ],
    [
      "timestamp > '2026-03-01 9:00:00'",
      parseError("2026-03-01 9:00:00", "error parsing time"),
    ],
    [
      "timestamp >= '2026-3-1'",
      parseError("2026-3-1", "timestamp must contain at least 10 characters"),
    ],
    [
      "timestamp > '20260301'",
      parseError("20260301", "timestamp must contain at least 10 characters"),
    ],
    [
      "timestamp > '2026-03-01Z'",
      parseError("2026-03-01Z", "invalid timestamp separator"),
    ],
    [
      "timestamp BETWEEN '2026-02-28' AND '2026-02-30'",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "timestamp IN ('2026-02-30')",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "'2026-02-30' <= timestamp",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "timestamp >= '2026-02-30' OR 1 = 1",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "timestamp >= '1500-01-01'",
      "Overflow converting 1500-01-01 00:00:00 to Nanosecond",
    ],
    [
      "timestamp < '2262-04-12'",
      "Overflow converting 2262-04-12 00:00:00 to Nanosecond",
    ],
    [
      "timestamp BETWEEN '2026-02-30' AND now()",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "timestamp IN ('2026-02-30', timestamp)",
      parseError("2026-02-30", "error parsing date"),
    ],
    [
      "timestamp = '2026-03-01T0900'",
      parseError("2026-03-01T0900", "error parsing time"),
    ],
    [
      "timestamp = '2026-03-02T09:00:00+24:00'",
      'Invalid timezone "+24:00": failed to parse timezone',
    ],
  ] as const)("%s is refused", ([where, reason]) =>
    Effect.gen(function* test() {
      const refused = yield* refusal(
        `SELECT count() FROM events WHERE ${where}`,
      );
      expect(refused).toMatchObject({ status: 400 });
      expect(refused.message).toContain(reason);
    }),
  );

  it.effect.each([
    ["timestamp >= '2024-02-29'", 1],
    ["timestamp > '2026-03-01T09:00'", 0],
    ["timestamp >= '2026-03-01 10:00:00'", 0],
    ["timestamp < '2026-03-01 10:00:00'", 1],
    ["timestamp = '2026-03-01T14:00:00+05:00'", 1],
    ["timestamp = '2026-03-01T14:30:00+05:30'", 1],
    ["timestamp = '2026-03-01T14:00+05:00'", 1],
    ["timestamp = '2026-03-01T09:00:00 UTC'", 1],
    ["timestamp = '2026-03-01T090000'", 1],
    ["timestamp < '2026-03-01T09:00:00.0000001Z'", 1],
    ["timestamp = '2026-03-01T09:00:00.0000001Z'", 0],
    ["timestamp <> '2026-03-01T09:00:00.0000001Z'", 1],
    ["timestamp IN ('2026-03-01T09:00:00.0000001Z')", 0],
    [
      "timestamp BETWEEN '2026-03-01T08:59:59.9999999Z' AND '2026-03-01T09:00:00.0000001Z'",
      1,
    ],
    ["timestamp = '2026-03-01T09:00:00.000001Z'", 0],
    ["timestamp >= '1677-09-21T00:12:43.145224192Z'", 1],
    ["timestamp >= '2026-03-01T23:59:60Z'", 0],
    ["timestamp BETWEEN '2026-03-01 08:00:00' AND '2026-03-01 09:00:00'", 1],
  ] as const)("%s counts %i", ([where, expected]) =>
    Effect.gen(function* test() {
      expect(yield* counted(where)).toEqual([[expected]]);
    }),
  );
});

describe("a date literal compared with toDate() is read as Basin reads it", () => {
  it.effect.each(["2026-02-30", "2026-13-01", "2026-03/01", "2026-3/1"])(
    "'%s' is refused",
    (literal) =>
      Effect.gen(function* test() {
        const refused = yield* refusal(
          `SELECT count() FROM events WHERE toDate(timestamp) = '${literal}'`,
        );
        expect(refused).toMatchObject({ status: 400 });
        expect(refused.message).toContain(
          `Cannot cast string '${literal}' to value of Date32 type`,
        );
      }),
  );

  it.effect.each([
    ["toDate(timestamp) = '2026-03-01'", 1],
    ["toDate(timestamp) = toDate(toDateTime('2026-03-01 00:00:00'))", 1],
    ["toDate(timestamp) = '2026-3-1'", 1],
    ["toDate(timestamp) IN ('2026-02-28', '2026-03-01')", 1],
    ["toDate(timestamp) > '1500-01-01'", 1],
    ["toDate(timestamp) >= '0001-01-01'", 1],
    ["toDate(timestamp) >= '0099-01-01'", 1],
    ["toDate(timestamp) = '+2026-03-01'", 1],
  ] as const)("%s counts %i", ([where, expected]) =>
    Effect.gen(function* test() {
      expect(yield* counted(where)).toEqual([[expected]]);
    }),
  );
});

describe("text inside a string literal is not read as SQL", () => {
  it.effect.each([
    ["'(1 % 0)'", "(1 % 0)"],
    [`'"x"."timestamp" = ''foo'''`, `"x"."timestamp" = 'foo'`],
  ] as const)("SELECT %s returns the text", ([expression, text]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT ${expression} FROM events`,
        AT_NINE,
      );
      expect(rows).toEqual([[text]]);
    }),
  );
});

describe("a constant Basin can't evaluate is refused", () => {
  it.effect.each(["1 % 0", "-1 % 0"])("%s", (expression) =>
    Effect.gen(function* test() {
      const refused = yield* refusal(`SELECT ${expression} FROM events`);
      expect(refused).toMatchObject({ status: 400 });
      expect(refused.message).toContain("Division by zero");
    }),
  );
});

describe("a constant that is not a number converts as HogQL converts it", () => {
  it.effect.each([
    ["toInt('abc')", null],
    ["toInt('12abc')", null],
    ["toInt('1.5')", null],
    ["toInt('1e3')", null],
    ["toInt(' 7 ')", null],
    ["toInt('9223372036854775808')", null],
    ["toInt('1234')", 1234],
    ["toInt('-42')", -42],
    ["toInt(toFloat('1e20'))", null],
    ["toFloat('x')", null],
    ["toFloat(' 1.5 ')", null],
    ["toFloat('nan')", null],
    ["toFloat('1e400')", null],
    ["toFloat('-2.5e1')", -25],
  ] as const)("%s gives %s", ([expression, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT ${expression} FROM events`,
        AT_NINE,
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});
