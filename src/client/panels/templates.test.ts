import { describe, expect, it } from "@effect/vitest";

import { dayIn } from "@/client/lib/dates";
import { DEFAULT_INSIGHTS, drawable } from "@/server/api/insight-query";

import QUERIES from "./__fixtures__/template-queries.json" with { type: "json" };
import { everyDay, TEMPLATES, templateOf } from "./templates.ts";
import { template as named } from "./testing.ts";

const expected = (name: string) => {
  const found = QUERIES.find((each) => each.name === name);
  if (found === undefined) {
    throw new Error(`no query for ${name}`);
  }
  return found.query;
};

describe("chart templates", () => {
  it.each([
    ["events-per-day", { days: 30 }],
    ["events-per-day", { days: 90, event: String.raw`it's a \ test` }],
    ["top-events", { days: 30 }],
    ["unique-users", { days: 30 }],
    ["open-errors", {}],
    ["recordings-per-day", { days: 30 }],
    ["event-count", { days: 30, event: "$pageview" }],
    ["top-pages", { days: 30 }],
    ["browsers", { days: 30 }],
  ])("build PostHog's query for %s %o", (kind, options) => {
    const template = TEMPLATES.find((each) => each.kind === kind);
    expect(template?.build(options)).toEqual(
      expected(`${kind} ${JSON.stringify(options)}`),
    );
  });

  it("build the default dashboard's queries", () => {
    for (const { name, query } of DEFAULT_INSIGHTS) {
      expect(query).toEqual(expected(`default ${name}`));
    }
  });

  it("can be drawn and recognised, in any field order", () => {
    for (const template of TEMPLATES) {
      for (const days of [7, 90]) {
        const built = template.build({
          ...(template.options.includes("days") ? { days } : {}),
          ...(template.needsEvent ? { event: "signup" } : {}),
        });
        const stored = Object.fromEntries(Object.entries(built).toReversed());
        const drawn = drawable(stored);
        expect(drawn).toMatchObject({ _tag: "Some" });
        expect(templateOf(built)?.kind).toBe(template.kind);
      }
    }
  });

  it("are not mistaken for an edited chart", () => {
    const template = TEMPLATES.find(({ kind }) => kind === "unique-users");
    const built = template?.build({ days: 30 });
    expect(built?.kind).toBe("DataVisualizationNode");
    if (built?.kind === "DataVisualizationNode") {
      expect(templateOf({ ...built, display: "ActionsBar" })).toBeUndefined();
    }
  });
});

describe("a daily SQL chart", () => {
  const at = Date.parse("2026-12-23T03:00:00Z");

  it.each([
    ["UTC", "2026-12-16", "2026-12-23"],
    ["America/New_York", "2026-12-15", "2026-12-22"],
  ])("shows the days without rows as zero in %s", (timezone, first, last) => {
    for (const kind of ["unique-users", "recordings-per-day"]) {
      const shown = everyDay(
        named(kind).build({ days: 7 }),
        [{ day: "2026-12-18", value: 5 }],
        dayIn(timezone, at),
      );
      expect(shown).toHaveLength(8);
      expect(shown[0]).toEqual({ day: first, value: 0 });
      expect(shown.at(-1)).toEqual({ day: last, value: 0 });
      expect(shown.filter(({ value }) => value !== 0)).toEqual([
        { day: "2026-12-18", value: 5 },
      ]);
    }
  });

  it("leaves other charts and empty answers alone", () => {
    const rows = [{ label: "/cart", value: 5 }];
    const today = dayIn("UTC", at);
    expect(
      everyDay(named("top-pages").build({ days: 7 }), rows, today),
    ).toEqual(rows);
    expect(
      everyDay(named("unique-users").build({ days: 7 }), [], today),
    ).toEqual([]);
  });
});

describe("a saved query", () => {
  const trends = DEFAULT_INSIGHTS[0]?.query;

  it.each([
    ["a setting we don't count by", { math: "dau" }],
    ["a filter we don't apply", { properties: [] }],
  ])("with %s isn't drawn as a plain count", (_name, extra) => {
    if (trends?.kind !== "InsightVizNode") {
      throw new Error("Events per day is not a trend");
    }
    const [series] = trends.source.series;
    expect(
      drawable({
        ...trends,
        source: { ...trends.source, series: [{ ...series, ...extra }] },
      }),
    ).toMatchObject({ _tag: "None" });
  });

  it.each(["HogQLQuery", "HawkQLQuery"])("draws a %s source", (kind) => {
    expect(
      drawable({
        kind: "DataVisualizationNode",
        source: { kind, query: "select 1", version: 2 },
        chartSettings: { showTotalRow: true },
      }),
    ).toMatchObject({ _tag: "Some" });
  });

  it.each([
    [100, "Some"],
    [200, "None"],
  ])("with %i issues is drawn only when we can list them all", (limit, tag) => {
    const [, , errors] = DEFAULT_INSIGHTS;
    if (errors?.query.kind !== "DataTableNode") {
      throw new Error("Open errors is not a list");
    }
    expect(
      drawable({ ...errors.query, source: { ...errors.query.source, limit } }),
    ).toMatchObject({ _tag: tag });
  });

  it("with a chart type we don't draw is refused", () => {
    expect(
      drawable({
        kind: "DataVisualizationNode",
        source: { kind: "HogQLQuery", query: "select 1" },
        display: "WorldMap",
      }),
    ).toMatchObject({ _tag: "None" });
  });
});
