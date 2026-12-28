import { describe, expect, it } from "vitest";

import { rejection, sqlOf } from "./testing.ts";

describe("an interval outside a date's arithmetic", () => {
  it.each([
    "select toIntervalDay(1)",
    "select toIntervalQuarter(2)",
    "select interval 1 day",
    "select interval 2 week, event from events",
    "select max(d) from (select toIntervalDay(1) as d from events)",
    "select toIntervalDay(1) from events limit 20000",
    "select timestamp + d from (select timestamp, toIntervalDay(1) as d from events)",
    "select toDate('2026-12-01') + d from (select toIntervalDay(1) as d)",
  ])("is refused in %s", (query) => {
    expect(rejection(query)).toMatch(
      /^(?:unsupported_syntax|limit_too_large)$/u,
    );
  });

  it.each([
    "select timestamp + toIntervalDay(1) from events",
    "select timestamp - interval 1 quarter from events",
    "select toDate('2026-12-01') + toIntervalWeek(1)",
    "select event from events where timestamp > now() - toIntervalQuarter(2)",
    "select t + interval 1 hour from (select timestamp - interval 1 day as t from events)",
  ])("still moves a date in %s", (query) => {
    expect(sqlOf(query)).toMatch(/INTERVAL|TIMESTAMP|DATE/u);
  });
});
