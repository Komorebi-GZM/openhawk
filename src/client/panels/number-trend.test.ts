import { describe, expect, it } from "@effect/vitest";

import type { PanelQuery } from "@/client/api/dashboards";

import { countsByDay, numberTrend } from "./number-trend.ts";
import { template } from "./testing.ts";

const DAY_MS = 86_400_000;
const FIRST = Date.parse("2026-12-09");

const sourceOf = (query: PanelQuery) => {
  if (query.kind !== "InsightVizNode") {
    throw new Error("a number chart is not a trend");
  }
  return query.source;
};

const week = sourceOf(
  template("event-count").build({ days: 7, event: "signup" }),
);
const rolling = {
  ...week,
  dateRange: { ...week.dateRange, explicitDate: true },
};

const daily = (counts: readonly number[]) =>
  counts.map((value, at) => ({
    name: new Date(FIRST + at * DAY_MS).toISOString().slice(0, 10),
    value,
  }));

const LONG_AGO = "2020-01-01";
const LAST_WEEK = [1, 1, 1, 1, 1, 1, 4];
const THIS_WEEK = [2, 2, 2, 2, 2, 2, 3];

describe("a number chart's trend", () => {
  it("compares whole days only, and still counts today in the number", () => {
    const trend = numberTrend(
      week,
      daily([...LAST_WEEK, ...THIS_WEEK, 5]),
      LONG_AGO,
    );
    expect(trend).toMatchObject({ value: 20, change: 0.5 });
    expect(trend.daily.map(({ value }) => value)).toEqual([...THIS_WEEK, 5]);
  });

  it("isn't changed by how much of today has passed", () => {
    const changes = [0, 500].map(
      (today) =>
        numberTrend(week, daily([...LAST_WEEK, ...THIS_WEEK, today]), LONG_AGO)
          .change,
    );
    expect(changes).toEqual([0.5, 0.5]);
  });

  it("has no change after a period without events", () => {
    expect(
      numberTrend(
        week,
        daily([0, 0, 0, 0, 0, 0, 0, ...THIS_WEEK, 5]),
        LONG_AGO,
      ),
    ).toMatchObject({ value: 20, change: undefined });
  });

  it.each([
    { created: "2026-12-08", first: 0, change: 0.4 },
    { created: "2026-12-09", first: 0, change: undefined },
    { created: "2026-12-09", first: 1, change: undefined },
    { created: "2026-12-13", first: 0, change: undefined },
    { created: "2026-12-23", first: 1, change: 3 / 11 },
  ])(
    "created $created with $first events on the first day, changes by $change",
    ({ created, first, change }) => {
      const found = numberTrend(
        week,
        daily([first, 1, 1, 1, 1, 1, 5, 2, 2, 2, 2, 2, 2, 2, 5]),
        created,
      ).change;
      expect(found).toBe(change);
    },
  );

  it("asks for both periods at once, one count for each day", () => {
    expect(countsByDay(week)).toEqual({
      ...sourceOf(
        template("events-per-day").build({ days: 14, event: "signup" }),
      ),
    });
  });

  it("asks for a rolling range as saved, and shows only its number", () => {
    expect(countsByDay(rolling)).toEqual(rolling);
    expect(
      numberTrend(rolling, [{ name: "", value: 20 }], LONG_AGO),
    ).toMatchObject({ value: 20, daily: [], change: undefined });
  });
});
