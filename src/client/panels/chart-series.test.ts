import { describe, expect, it } from "@effect/vitest";

import { rowsOf } from "@/client/api/sql";

import { drawnOf } from "./chart-series.ts";

const ROWS = [
  { day: "2026-12-01", browser: "Chrome", views: 5, users: null },
  { day: "2026-12-01", browser: "Safari", views: "2", users: 1 },
  { day: "2026-12-02", browser: "Chrome", views: 7, users: 3 },
];

describe("a SQL chart's series", () => {
  it("are the chosen columns, with their settings", () => {
    const { series, points, named } = drawnOf(
      {
        xAxis: { column: "day" },
        yAxis: [
          { column: "views", settings: { display: { label: "Views" } } },
          {
            column: "users",
            settings: {
              formatting: { suffix: " people" },
              display: {
                color: "#1d4aff",
                displayType: "bar",
                yAxisPosition: "right",
              },
            },
          },
        ],
      },
      ROWS,
      "line",
    );
    expect(series).toMatchObject([
      { key: "s0", label: "Views", type: "line", axis: "left" },
      {
        key: "s1",
        label: "users",
        type: "bar",
        axis: "right",
        color: "#1d4aff",
        formatting: { suffix: " people" },
      },
    ]);
    expect(points[0]).toEqual({ category: "2026-12-01", s0: 5, s1: null });
    expect(points[1]).toEqual({ category: "2026-12-01", s0: 2, s1: 1 });
    expect(named).toBe(false);
  });

  it("are found by the name of a column without an alias", () => {
    const names = [
      "toDate(timestamp)",
      String.raw`countIf(in(event, tuple('a, "b"', 'it\'s.c')))`,
      "__proto__",
    ];
    const [day = "", ...measures] = names;
    const { points } = drawnOf(
      {
        xAxis: { column: day },
        yAxis: measures.map((column) => ({ column })),
      },
      rowsOf({ columns: names, results: [["2026-12-01", 4, 5]] }),
      "line",
    );
    expect(points).toEqual([{ category: "2026-12-01", s0: 4, s1: 5 }]);
  });

  it("show empty values as zero only when the chart asks for it", () => {
    const users = { xAxis: { column: "day" }, yAxis: [{ column: "users" }] };
    const first = (settings: typeof users & { showNullsAsZero?: boolean }) =>
      drawnOf(settings, ROWS, "line").points[0]?.["s0"];
    expect(first(users)).toBeNull();
    expect(first({ ...users, showNullsAsZero: true })).toBe(0);
  });

  it("are one per value of the breakdown column", () => {
    const { series, points } = drawnOf(
      {
        xAxis: { column: "day" },
        yAxis: [{ column: "views" }],
        seriesBreakdownColumn: "browser",
      },
      ROWS,
      "bar",
    );
    expect(series.map(({ label }) => label)).toEqual(["Chrome", "Safari"]);
    expect(points).toEqual([
      { category: "2026-12-01", s0: 5, s1: 2 },
      { category: "2026-12-02", s0: 7, s1: null },
    ]);
  });

  it("add up rows with the same category and breakdown value", () => {
    const { series, points } = drawnOf(
      {
        yAxis: [{ column: "views" }, { column: "users" }],
        xAxis: { column: "day" },
        seriesBreakdownColumn: "browser",
      },
      [...ROWS, { day: "2026-12-01", browser: "Chrome", views: 4, users: 2 }],
      "bar",
    );
    expect(series.map(({ label }) => label)).toEqual([
      "views - Chrome",
      "views - Safari",
      "users - Chrome",
      "users - Safari",
    ]);
    expect(points[0]).toMatchObject({ s0: 9, s1: 2, s2: 2, s3: 1 });
  });

  it("keep a missing breakdown value apart from an empty one", () => {
    const day = "2026-12-01";
    const { series, points } = drawnOf(
      {
        xAxis: { column: "day" },
        yAxis: [{ column: "views" }],
        seriesBreakdownColumn: "browser",
      },
      [
        { day, browser: null, views: 5 },
        { day, browser: "", views: 2 },
      ],
      "bar",
    );
    expect(points).toEqual([{ category: day, s0: 5, s1: 2 }]);
    expect(new Set(series.map(({ label }) => label)).size).toBe(2);
  });

  it("are the 50 largest breakdown values, with a count of them all", () => {
    const rows = Array.from({ length: 60 }, (_value, at) => ({
      day: "2026-12-01",
      page: `/${at}`,
      views: at,
    }));
    const { series, cut } = drawnOf(
      {
        xAxis: { column: "day" },
        yAxis: [{ column: "views" }],
        seriesBreakdownColumn: "page",
      },
      rows,
      "bar",
    );
    expect(series).toHaveLength(50);
    expect(series[0]?.label).toBe("/59");
    expect(series.at(-1)?.label).toBe("/10");
    expect(cut).toBe(60);
  });

  it("turn a share into a percentage", () => {
    const { points } = drawnOf(
      {
        yAxis: [
          { column: "rate", settings: { formatting: { style: "percent" } } },
        ],
      },
      [{ day: "2026-12-01", rate: 0.07 }],
      "line",
    );
    expect(points[0]?.["s0"]).toBe(7);
  });

  it("default to every number column, over the first other column", () => {
    const { series, points } = drawnOf(
      {},
      [{ name: "a", hits: 1, clicks: 2 }],
      "bar",
    );
    expect(series.map(({ label }) => label)).toEqual(["hits", "clicks"]);
    expect(points).toEqual([{ category: "a", s0: 1, s1: 2 }]);
  });

  it("take only plain hex colors, since they end up in a stylesheet", () => {
    const color = "red}</style><script>alert(1)</script>";
    const { series } = drawnOf(
      { yAxis: [{ column: "views", settings: { display: { color } } }] },
      ROWS,
      "bar",
    );
    expect(series[0]?.color).toBe("var(--o-bar)");
  });
});
