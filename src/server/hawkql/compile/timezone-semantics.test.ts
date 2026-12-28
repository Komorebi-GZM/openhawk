import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { compiled, rejection, sqlOf, withScope } from "./testing.ts";

beforeAll(() => loadParser());

describe("HogQL timezone semantics", () => {
  const ny = { timezone: "America/New_York" };

  it("parses text and dates in the project zone", () => {
    expect(
      sqlOf("select count() from events where timestamp >= '2026-03-01'", ny),
    ).toContain(
      `("t1"."timestamp" >= CAST('2026-03-01T05:00:00.000000Z' AS TIMESTAMP))`,
    );
    expect(
      sqlOf(
        "select count() from events where timestamp >= toDate('2026-07-01')",
        ny,
      ),
    ).toContain(`CAST('2026-07-01T04:00:00.000000Z' AS TIMESTAMP)`);
    expect(sqlOf("select toDateTime('2026-03-08 02:30:00')", ny)).toContain(
      `CAST('2026-03-08T06:30:00.000000Z' AS TIMESTAMP)`,
    );
    expect(
      sqlOf("select toDateTime('2026-01-01 00:00:00', 'Asia/Kolkata')"),
    ).toContain(`CAST('2025-12-31T18:30:00.000000Z' AS TIMESTAMP)`);
  });

  it("takes today() and calendar days from the zone's clock", () => {
    expect(
      sqlOf("select today()", { ...ny, now: "2026-12-16T03:00:00.000000Z" }),
    ).toContain(`CAST('2026-12-15' AS DATE)`);
    expect(
      sqlOf(
        "select count() from events where timestamp >= now() - INTERVAL 7 DAY",
        {
          ...ny,
          now: "2026-03-10T12:00:00.000000Z",
        },
      ),
    ).toContain(`CAST('2026-03-03T13:00:00.000000Z' AS TIMESTAMP)`);
    expect(
      rejection("select timestamp - INTERVAL 21 YEAR from events", ny),
    ).toBe("unsupported_syntax");
    expect(
      sqlOf("select timestamp - INTERVAL 1 HOUR from events", ny),
    ).toContain(`("t1"."timestamp" - INTERVAL '1 hours')`);
  });

  it("keeps toTimeZone's zone through a subquery", () => {
    const sql = sqlOf(
      "select toString(toDate(t)) from (select toTimeZone(min(timestamp), 'Asia/Kolkata') as t from events)",
    );
    expect(sql).toContain(`("t2"."c0" + INTERVAL '330 minutes')`);
  });

  it("prints a zoned date-time as its wall clock", () => {
    const sql = sqlOf(
      "select toString(toTimeZone(timestamp, 'Asia/Kolkata')) from events",
    );
    expect(sql).toContain(
      `to_char((CASE WHEN ("t1"."timestamp" = CAST('1970-01-01T00:00:00.000000Z' AS TIMESTAMP)) THEN CAST('1970-01-01T05:30:00.000000Z' AS TIMESTAMP) WHEN ("t1"."timestamp" < CAST('2019-11-02T00:00:00.000000Z' AS TIMESTAMP)) THEN CAST(concat('HawkQL converts to Asia/Kolkata only between `,
    );
    expect(sql).toContain(`("t1"."timestamp" + INTERVAL '330 minutes')`);
  });

  it.each([
    "select toString(toDate(toTimeZone(timestamp, 'Australia/Lord_Howe'))) as day, count() from events group by day order by day",
    "select toStartOfDay(timestamp) as d, toStartOfWeek(timestamp) as w, toStartOfMonth(timestamp) as m, toString(timestamp) as s from events",
    "select toDate(timestamp + INTERVAL 1 MONTH) as d, timestamp - INTERVAL 1 DAY as t from events where timestamp + INTERVAL 1 WEEK > '2026-01-01'",
    "select count() from events where timestamp between '2026-01-01' and toDate('2026-02-01') and toDate(timestamp) in ('2026-01-05', '2026-01-06')",
  ])("prints SQL the lake checker accepts in a DST zone: %s", (query) => {
    const result = compiled(query, { timezone: "Australia/Lord_Howe" });
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it.each([
    "select toStartOfDay(timestamp) + INTERVAL 1 DAY as d, count() from events group by d order by d",
    "select toStartOfDay(timestamp) as day, day - INTERVAL 1 WEEK as before, count() from events group by day",
    "select toStartOfDay(timestamp - INTERVAL 1 MONTH) as d, count() from events group by d",
    "select timestamp + INTERVAL 1 DAY + INTERVAL 1 DAY from events",
  ])(
    "adds to a long time only where the engine reads the clock alike: %s",
    (query) => {
      expect(checkLakeQuery(withScope(sqlOf(query, ny)))).toBeUndefined();
      for (const timezone of [
        "Australia/Lord_Howe",
        "Antarctica/Troll",
        "Africa/Casablanca",
        "Africa/El_Aaiun",
      ]) {
        expect([timezone, rejection(query, { timezone })]).toEqual([
          timezone,
          "too_complex",
        ]);
      }
    },
  );

  it.each([
    "America/Edmonton",
    "America/Inuvik",
    "America/Rainy_River",
    "America/Vancouver",
    "America/Winnipeg",
    "America/Yellowknife",
    "Canada/Central",
    "Canada/Mountain",
    "Canada/Pacific",
    "Europe/Chisinau",
    "Europe/Tiraspol",
  ])("refuses to add to a long time in %s", (timezone) => {
    expect(
      rejection("select toStartOfDay(timestamp) + INTERVAL 1 DAY from events", {
        timezone,
      }),
    ).toBe("too_complex");
  });

  it("keeps a Lord Howe day-by-day query well under the SQL cap", () => {
    const result = compiled(
      `select toString(toDate(toTimeZone(timestamp, 'Australia/Lord_Howe'))) as day,
              toStartOfDay(toTimeZone(timestamp, 'Australia/Lord_Howe')) as start,
              count() from events group by day, start`,
    );
    expect(new TextEncoder().encode(result.sql).length).toBeLessThan(20_000);
  });
});
