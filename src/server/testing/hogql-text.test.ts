import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { at, values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const expectRows = (
  query: string,
  records: readonly StreamRecord[],
  expected: readonly (readonly unknown[])[],
  timezone = "UTC",
) =>
  Effect.gen(function* () {
    for (const run of [runOnStandIn, runInMemory]) {
      const { rows } = yield* run(query, records, { env: { timezone } });
      expect(rows).toEqual(expected);
    }
  });

describe("a decimal turned into text, as in ClickHouse 26.9", () => {
  it.effect.each([
    [4, "4"],
    ["4", "4"],
    [-3, "-3"],
    [0, "0"],
    [100, "100"],
    [1_000_000, "1000000"],
    [4.5, "4.5"],
    [4.05, "4.05"],
    [-0.001, "-0.001"],
    [9_007_199_254_740_991, "9007199254740991"],
    [1e16, "10000000000000000"],
    [-123_456_789_012_345_680, "-123456789012345680"],
    [1.5e18, "1500000000000000000"],
    [1e20, "100000000000000000000"],
    [9.99e20, "999000000000000000000"],
    [-9.99e20, "-999000000000000000000"],
  ] as const)("%j is '%s'", ([size, text]) =>
    expectRows(
      "select toString(toFloat(properties.size)), concat('v', toFloat(properties.size)), CAST(toFloat(properties.size) AS String) from events",
      values("size", [size]),
      [[text, `v${text}`, text]],
    ),
  );

  it.effect("groups and compares with whole-number text", () =>
    expectRows(
      "select toString(toFloat(properties.size)) as size, count() from events where toString(toFloat(properties.size)) = '4' group by size",
      values("size", [4, "4", "4.0", 4.5]),
      [["4", 3]],
    ),
  );

  it.effect("keeps null", () =>
    expectRows(
      "select toString(toFloat(properties.size)) from events",
      values("size", ["big", null]),
      [[null], [null]],
    ),
  );
});

describe("upper and lower case, as in ClickHouse 26.9", () => {
  it.effect("changes only the letters A to Z, unless asked for UTF8", () =>
    expectRows(
      "select upper(properties.city), lower(properties.city) from events",
      values("city", ["Zürich, BÄSEL"]),
      [["ZüRICH, BÄSEL", "zürich, bÄsel"]],
    ),
  );

  it.effect("changes every letter in UTF8", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runInMemory(
        "select upperUTF8(properties.city), lowerUTF8(properties.city) from events",
        values("city", ["Zürich, BÄSEL"]),
      );
      expect(rows).toEqual([["ZÜRICH, BÄSEL", "zürich, bäsel"]]);
    }),
  );
});

const KOLKATA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";

describe("a time turned into text, as in ClickHouse 26.9", () => {
  const EVENTS = [at(1, "2026-12-15T11:59:59.100000Z")];

  it.effect.each([
    ["toDateTime(timestamp)", "2026-12-15 17:29:59"],
    ["toStartOfMinute(timestamp)", "2026-12-15 17:29:00"],
    ["toStartOfFiveMinutes(timestamp)", "2026-12-15 17:25:00"],
    ["toStartOfInterval(timestamp, INTERVAL 1 HOUR)", "2026-12-15 17:00:00"],
    ["toStartOfHour(timestamp)", "2026-12-15 17:00:00"],
    ["toStartOfDay(timestamp)", "2026-12-15 00:00:00"],
    ["dateTrunc('second', timestamp)", "2026-12-15 17:29:59"],
    ["dateTrunc('minute', timestamp, 'UTC')", "2026-12-15 11:59:00"],
    ["toDateTime(toDate(timestamp))", "2026-12-15 00:00:00"],
    ["fromUnixTimestamp(toUnixTimestamp(timestamp))", "2026-12-15 11:59:59"],
    [
      "toDateTime(fromUnixTimestamp(toUnixTimestamp(timestamp)))",
      "2026-12-15 17:29:59",
    ],
    ["max(toStartOfHour(timestamp))", "2026-12-15 17:00:00"],
    ["toDateTime('2026-12-15')", "2026-12-15 00:00:00"],
    ["toDateTime('2026-12-15 10:20:30')", "2026-12-15 10:20:30"],
    ["toDateTime('2026-12-15 10:20:30.5')", "2026-12-15 10:20:30.500000"],
    ["toDateTime('2026-12-15T10:20:30')", "2026-12-15 10:20:30.000000"],
    ["coalesce(toStartOfHour(timestamp), timestamp)", "2026-12-15 17:00:00"],
    ["ifNull(null, toStartOfHour(timestamp))", "2026-12-15 17:00:00"],
    [
      "coalesce(nullIf(toStartOfHour(timestamp), now()), timestamp)",
      "2026-12-15 17:00:00.000000",
    ],
    ["toStartOfHour(timestamp) + INTERVAL 1 HOUR", "2026-12-15 18:00:00"],
    ["timestamp", "2026-12-15 17:29:59.100000"],
    [
      "if(event = 'example', toStartOfHour(timestamp), timestamp)",
      "2026-12-15 17:00:00.000000",
    ],
  ] as const)("%s is '%s'", ([time, text]) =>
    expectRows(
      `select toString(${time}) from events`,
      EVENTS,
      [[text]],
      KOLKATA,
    ),
  );

  it.effect("labels an hour in a zone whose clocks change", () =>
    expectRows(
      "select concat('from ', toStartOfHour(timestamp)) from events order by timestamp",
      [at(2, "2026-07-15T11:59:59.100000Z"), ...EVENTS],
      [["from 2026-07-15 07:00:00"], ["from 2026-12-15 06:00:00"]],
      NEW_YORK,
    ),
  );
});

describe("a date plus an interval, as in ClickHouse 26.9", () => {
  const EVENTS = [at(1, "2026-12-15T11:00:00.000000Z")];

  it.effect.each([
    ["+ INTERVAL 1 DAY", "2026-12-16", "2026-12-16"],
    ["- INTERVAL 2 WEEK", "2026-12-01", "2026-12-01"],
    [
      "+ INTERVAL 1 HOUR",
      "2026-12-14T19:30:00.000000000Z",
      "2026-12-15 01:00:00",
    ],
    [
      "- INTERVAL 30 MINUTE",
      "2026-12-14T18:00:00.000000000Z",
      "2026-12-14 23:30:00",
    ],
  ] as const)("%s is %s and reads '%s'", ([shift, value, text]) =>
    expectRows(
      `select toDate(timestamp) ${shift}, toString(toDate(timestamp) ${shift}) from events`,
      EVENTS,
      [[value, text]],
      KOLKATA,
    ),
  );

  it.effect.each([
    ["UTC", 2],
    [NEW_YORK, 1],
  ] as const)("filters from an hour of today in %s", ([timezone, expected]) =>
    expectRows(
      "select count() from events where timestamp >= toDate(now()) + INTERVAL 9 HOUR",
      [
        at(1, "2026-12-15T08:59:00.000000Z"),
        at(2, "2026-12-15T09:00:00.000000Z"),
        at(3, "2026-12-15T14:00:00.000000Z"),
      ],
      [[expected]],
      timezone,
    ),
  );
});
