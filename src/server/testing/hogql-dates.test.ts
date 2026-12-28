import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { CompileEnv } from "../hawkql/compile/index.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { at } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const rowsOf = (
  query: string,
  records: readonly StreamRecord[],
  env: Partial<CompileEnv> = {},
) => runOnStandIn(query, records, { env }).pipe(Effect.map(({ rows }) => rows));

describe("dateDiff gives ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["second", "2026-12-16T10:00:00.9Z", "2026-12-16T10:00:01.1Z", "UTC", 1],
    ["second", "2026-12-16T10:00:00.1Z", "2026-12-16T10:00:00.9Z", "UTC", 0],
    ["minute", "2026-12-16T10:00:59Z", "2026-12-16T10:01:00Z", "UTC", 1],
    ["hour", "2026-12-16T10:59:00Z", "2026-12-16T11:01:00Z", "UTC", 1],
    ["hour", "2026-12-16T04:59:00Z", "2026-12-16T05:01:00Z", "Asia/Kolkata", 0],
    ["hour", "2026-12-16T05:29:00Z", "2026-12-16T05:31:00Z", "Asia/Kolkata", 1],
    [
      "hour",
      "2026-10-03T15:20:00Z",
      "2026-10-03T16:40:00Z",
      "Australia/Adelaide",
      2,
    ],
    [
      "hour",
      "2026-03-08T05:00:00Z",
      "2026-03-09T04:00:00Z",
      "America/New_York",
      23,
    ],
    [
      "hour",
      "2026-11-01T04:00:00Z",
      "2026-11-02T05:00:00Z",
      "America/New_York",
      25,
    ],
    [
      "day",
      "2026-11-01T04:00:00Z",
      "2026-11-02T05:00:00Z",
      "America/New_York",
      1,
    ],
    [
      "day",
      "2026-12-14T04:30:00Z",
      "2026-12-14T05:30:00Z",
      "America/New_York",
      1,
    ],
    ["day", "2026-12-14T04:30:00Z", "2026-12-14T05:30:00Z", "UTC", 0],
    ["week", "2026-12-12T12:00:00Z", "2026-12-13T12:00:00Z", "UTC", 0],
    ["week", "2026-12-13T12:00:00Z", "2026-12-14T12:00:00Z", "UTC", 1],
    [
      "week",
      "2026-12-14T04:59:00Z",
      "2026-12-14T05:00:00Z",
      "America/New_York",
      1,
    ],
    ["month", "2025-01-31T00:00:00Z", "2026-02-01T00:00:00Z", "UTC", 13],
    ["quarter", "2025-12-31T23:00:00Z", "2026-04-01T00:00:00Z", "UTC", 2],
    ["year", "2025-12-31T23:59:59Z", "2026-01-01T00:00:00Z", "UTC", 1],
    [
      "year",
      "2025-12-31T23:59:59Z",
      "2026-01-01T00:00:00Z",
      "America/New_York",
      0,
    ],
  ] as const)(
    "%s from %s to %s in %s",
    ([unit, from, to, timezone, expected]) =>
      Effect.gen(function* test() {
        const rows = yield* rowsOf(
          `SELECT dateDiff('${unit}', min(timestamp), max(timestamp)), date_diff('${unit}', max(timestamp), min(timestamp)) + ${expected} FROM events`,
          [at(1, from), at(2, to)],
          { timezone },
        );
        expect(rows).toEqual([[expected, 0]]);
      }),
  );

  it.effect("reads a date as midnight in the zone it names", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT dateDiff('second', toDate('2026-12-16'), max(timestamp), 'America/New_York'), dateDiff('hour', toDate('2026-12-16'), max(timestamp), 'America/New_York'), dateDiff('month', NULL, max(timestamp)) FROM events",
        [at(1, "2026-12-16T06:00:00Z")],
        { timezone: "America/New_York" },
      );
      expect(rows).toEqual([[3600, 1, null]]);
    }),
  );
});

describe("toDateTime cuts a date-time to whole seconds, as in ClickHouse 27.1", () => {
  const EVENTS = [
    "2026-12-15T11:59:59.100000Z",
    "2026-12-15T11:59:59.900000Z",
    "2026-12-15T12:00:00.000000Z",
  ].map((timestamp, index) => at(index + 1, timestamp));

  it.effect("so a second is one group", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toDateTime(timestamp) AS second, count() FROM events GROUP BY second ORDER BY second",
        EVENTS,
      );
      expect(rows).toEqual([
        ["2026-12-15T11:59:59.000000000Z", 2],
        ["2026-12-15T12:00:00.000000000Z", 1],
      ]);
    }),
  );

  it.effect.each([
    ["toDateTime(timestamp) = toDateTime('2026-12-15 11:59:59')", 2],
    ["toDateTime(timestamp) <= toDateTime('2026-12-15 11:59:59')", 2],
    ["toDateTime(timestamp) > toDateTime('2026-12-15 11:59:59')", 1],
    [
      "toDateTime(timestamp) BETWEEN '2026-12-15 11:59:59' AND toDateTime('2026-12-15 11:59:59')",
      2,
    ],
    ["toDateTime(timestamp, 'America/New_York') = '2026-12-15 06:59:59'", 2],
    ["CAST(timestamp AS DateTime) = toDateTime('2026-12-15 11:59:59')", 2],
    ["timestamp >= toDateTime(toDateTime('2026-12-15 11:59:59.5'))", 3],
    ["timestamp >= toDateTime('2026-12-15 11:59:59.5')", 2],
    ["timestamp >= toDateTime('2026-12-15 06:59:59.5', 'America/New_York')", 2],
  ] as const)("in %s", ([where, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT count() FROM events WHERE ${where}`,
        EVENTS,
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});

describe("dateTrunc gives ClickHouse 26.9's answers", () => {
  const NEW_YORK = { timezone: "America/New_York" };

  it.effect.each([
    ["second", "2026-11-01T06:37:10.900000Z", "2026-11-01T06:37:10.000000000Z"],
    ["minute", "2026-11-01T06:37:10.900000Z", "2026-11-01T06:37:00.000000000Z"],
    ["hour", "2026-11-01T06:37:10.900000Z", "2026-11-01T06:00:00.000000000Z"],
    ["DAY", "2026-11-01T06:37:10.900000Z", "2026-11-01T04:00:00.000000000Z"],
    ["week", "2027-01-01T03:00:00.000000Z", "2026-12-28"],
    ["month", "2027-01-01T03:00:00.000000Z", "2026-12-01"],
    ["quarter", "2027-01-01T03:00:00.000000Z", "2026-10-01"],
    ["year", "2027-01-01T03:00:00.000000Z", "2026-01-01"],
  ] as const)("%s of %s in New York is %s", ([unit, time, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT dateTrunc('${unit}', timestamp), date_trunc('${unit}', timestamp) FROM events`,
        [at(1, time)],
        { ...NEW_YORK, now: "2027-01-02T00:00:00.000000Z" },
      );
      expect(rows).toEqual([[expected, expected]]);
    }),
  );

  it.effect("keeps the two 1 o'clocks apart when the clocks go back", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toStartOfHour(timestamp) AS hour, count() FROM events GROUP BY hour ORDER BY hour",
        [at(1, "2026-11-01T05:37:10Z"), at(2, "2026-11-01T06:37:10Z")],
        NEW_YORK,
      );
      expect(rows).toEqual([
        ["2026-11-01T05:00:00.000000000Z", 1],
        ["2026-11-01T06:00:00.000000000Z", 1],
      ]);
    }),
  );
});

describe("starts of minutes and intervals give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["toStartOfMinute(timestamp)", "UTC", "13:47:00"],
    ["toStartOfFiveMinutes(timestamp)", "UTC", "13:45:00"],
    ["toStartOfFiveMinute(timestamp)", "UTC", "13:45:00"],
    ["toStartOfTenMinutes(timestamp)", "UTC", "13:40:00"],
    ["toStartOfFifteenMinutes(timestamp)", "UTC", "13:45:00"],
    ["toStartOfTenMinutes(timestamp)", "Asia/Kathmandu", "13:40:00"],
    ["toStartOfInterval(timestamp, INTERVAL 30 MINUTE)", "UTC", "13:30:00"],
    [
      "toStartOfInterval(timestamp, INTERVAL 30 MINUTE)",
      "Asia/Kathmandu",
      "13:30:00",
    ],
    ["toStartOfInterval(timestamp, toIntervalSecond(20))", "UTC", "13:47:40"],
    [
      "toStartOfInterval(timestamp, INTERVAL 1 HOUR)",
      "Asia/Kathmandu",
      "13:15:00",
    ],
    [
      "toStartOfInterval(timestamp, INTERVAL 1 DAY)",
      "America/New_York",
      "05:00:00",
    ],
  ] as const)("%s in %s starts at %s", ([call, timezone, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${call} FROM events`,
        [at(1, "2026-12-16T13:47:58.923456Z")],
        { timezone },
      );
      expect(rows).toEqual([[`2026-12-16T${expected}.000000000Z`]]);
    }),
  );

  it.effect("start a one-week interval on Monday, as a date", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toStartOfInterval(timestamp, INTERVAL 1 WEEK), toStartOfInterval(timestamp, INTERVAL 1 MONTH) FROM events",
        [at(1, "2026-12-16T13:47:58.923456Z")],
      );
      expect(rows).toEqual([["2026-12-14", "2026-12-01"]]);
    }),
  );
});

describe("date parts give ClickHouse 26.9's answers", () => {
  const PARTS =
    "toYear(t), toQuarter(t), toMonth(t), toDayOfMonth(t), toDayOfWeek(t), toDayOfYear(t), toISOWeek(t), toYYYYMM(t), toYYYYMMDD(t)";

  it.effect.each([
    [
      "2027-01-01T03:47:58.900000Z",
      "America/New_York",
      [2026, 4, 12, 31, 4, 365, 53, 202_612, 20_261_231, 22, 47, 58],
    ],
    [
      "2026-12-13T23:05:09.000000Z",
      "UTC",
      [2026, 4, 12, 13, 7, 347, 50, 202_612, 20_261_213, 23, 5, 9],
    ],
  ] as const)("for %s in %s", ([time, timezone, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${PARTS}, toHour(t), toMinute(t), toSecond(t) FROM (SELECT timestamp AS t FROM events)`,
        [at(1, time)],
        { timezone, now: "2027-01-02T00:00:00.000000Z" },
      );
      expect(rows).toEqual([expected]);
    }),
  );

  it.effect("for a date", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT ${PARTS} FROM (SELECT toDate(timestamp) AS t FROM events)`,
        [at(1, "2027-01-01T03:47:58.900000Z")],
        { now: "2027-01-02T00:00:00.000000Z" },
      );
      expect(rows).toEqual([[2027, 1, 1, 1, 5, 1, 53, 202_701, 20_270_101]]);
    }),
  );
});

describe("toUnixTimestamp gives ClickHouse 26.9's answers", () => {
  it.effect("in whole seconds, with a date as midnight UTC", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toUnixTimestamp(timestamp), toUnixTimestamp(toDate(timestamp)), toUnixTimestamp(toDateTime('2026-12-16 00:00:00')), toUnixTimestamp(NULL) FROM events",
        [at(1, "2026-12-16T13:47:58.923456Z")],
        { timezone: "America/New_York" },
      );
      expect(rows).toEqual([
        [1_797_428_878, 1_797_379_200, 1_797_397_200, null],
      ]);
    }),
  );
});

describe("formatDateTime gives ClickHouse 26.9's answers", () => {
  it.effect.each([
    [
      "'%W %e %M %Y, %h:%i %p'",
      "2026-02-06T03:07:08Z",
      "Friday 6 February 2026, 03:07 AM",
    ],
    ["'%a %b %T'", "2026-02-06T03:07:08Z", "Fri Feb 03:07:08"],
    [
      "'%D|%r|%R|%F|%y|%j|%u|%w|%V|%G|%I|%S|%s|100%%|T%HZ'",
      "2026-02-06T03:07:08Z",
      "02/06/26|03:07 AM|03:07|2026-02-06|26|037|5|5|06|2026|03|08|08|100%|T03Z",
    ],
    ["'%h %p'", "2026-02-06T00:07:08Z", "12 AM"],
    ["'%I %p %u %w'", "2026-02-08T12:07:08Z", "12 PM 7 0"],
    ["'%H:%i', 'Asia/Tokyo'", "2026-02-06T03:07:08Z", "12:07"],
    [
      "'%Y-%m-%d %H:%i', 'America/New_York'",
      "2026-02-06T03:07:08Z",
      "2026-02-05 22:07",
    ],
  ] as const)("%s", ([format, time, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT formatDateTime(timestamp, ${format}) FROM events`,
        [at(1, time)],
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("for a date, as midnight, and in the project's zone", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT formatDateTime(toDate('2027-01-01'), '%G-W%V %H:%i'), formatDateTime(timestamp, '%Y-%m-%d %H:%i') FROM events",
        [at(1, "2026-02-06T03:07:08Z")],
        { timezone: "America/New_York" },
      );
      expect(rows).toEqual([["2026-W53 00:00", "2026-02-05 22:07"]]);
    }),
  );
});

describe("toStartOfWeek's mode gives ClickHouse 26.9's answers", () => {
  it.effect("starting weeks on Sunday for 0 and on Monday for 1", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT toStartOfWeek(timestamp, 0), toStartOfWeek(timestamp, 1), toStartOfWeek(timestamp) FROM events",
        [at(1, "2026-12-16T13:47:58Z")],
      );
      expect(rows).toEqual([["2026-12-13", "2026-12-14", "2026-12-13"]]);
    }),
  );
});

describe("clock differences follow ClickHouse 26.9's zones", () => {
  it.effect.each([
    ["Asia/Singapore", "2026-01-01T04:29:00Z", "2026-01-01T04:31:00Z", 1],
    ["Asia/Singapore", "2026-01-01T04:59:00Z", "2026-01-01T05:01:00Z", 0],
    ["Asia/Kathmandu", "2026-01-01T04:14:00Z", "2026-01-01T04:16:00Z", 0],
    ["Asia/Kathmandu", "2026-01-01T04:29:00Z", "2026-01-01T04:31:00Z", 1],
    ["Pacific/Chatham", "2026-01-01T04:44:00Z", "2026-01-01T04:46:00Z", 1],
    ["Australia/Lord_Howe", "2026-04-04T14:10:00Z", "2026-04-04T15:01:00Z", 1],
    ["Australia/Lord_Howe", "2026-04-04T14:10:00Z", "2026-04-04T14:59:00Z", 0],
  ] as const)("in %s from %s to %s is %i hours", ([zone, from, to, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT dateDiff('hour', min(timestamp), max(timestamp)) FROM events",
        [at(1, from), at(2, to)],
        { timezone: zone },
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("and count 24 hours between dates unless a zone is named", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT dateDiff('hour', toDate('2026-03-08'), toDate(max(timestamp))), dateDiff('hour', toDate('2026-03-08'), toDate('2026-03-09'), 'America/New_York') FROM events",
        [at(1, "2026-03-09T16:00:00Z")],
        { timezone: "America/New_York" },
      );
      expect(rows).toEqual([[24, 23]]);
    }),
  );

  it.effect("and a constant date starts at midnight in a time filter", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT count() FROM events WHERE timestamp >= toStartOfMinute(toDateTime(toDate(toDateTime('2026-12-16 15:42:30'))))",
        [at(1, "2026-12-16T11:00:00Z"), at(2, "2026-12-15T23:59:00Z")],
      );
      expect(rows).toEqual([[1]]);
    }),
  );

  it.effect("and the first value's zone is the result's zone", () =>
    Effect.gen(function* test() {
      const tokyo = "toTimeZone(timestamp, 'Asia/Tokyo')";
      const rows = yield* rowsOf(
        `SELECT toHour(greatest(timestamp, ${tokyo})), toHour(least(${tokyo}, timestamp)), toHour(coalesce(timestamp, ${tokyo})), toHour(if(event = 'none', ${tokyo}, timestamp)), toHour(multiIf(event = 'none', timestamp, ${tokyo})), toHour(CASE WHEN event = 'none' THEN ${tokyo} ELSE timestamp END) FROM events`,
        [at(1, "2026-12-16T03:00:00Z")],
      );
      expect(rows).toEqual([[3, 12, 3, 12, 3, 12]]);
    }),
  );
});
