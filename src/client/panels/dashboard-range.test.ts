import { describe, expect, it } from "@effect/vitest";

import type { PanelQuery } from "@/client/api/dashboards";
import { DEFAULT_INSIGHTS } from "@/server/api/insight-query";

import { rangedPanel, savedRange } from "./dashboard-range.ts";
import { TEMPLATES } from "./templates.ts";
import { template } from "./testing.ts";

const RANGED = TEMPLATES.filter(({ options }) => options.includes("days"));

const sqlPanel = (query: string): PanelQuery => ({
  kind: "DataVisualizationNode",
  source: { kind: "HawkQLQuery", query },
  display: "BoldNumber",
});

describe("temporary dashboard date ranges", () => {
  it.each([
    [{ date_from: "-7d" }, 7],
    [{ date_from: "-90d", date_to: null }, 90],
    [{}, 30],
  ])("start from the one saved with the dashboard: %j", (filters, days) => {
    expect(savedRange({ filters })).toBe(days);
  });

  it.each(RANGED.map(({ kind }) => kind))(
    "rebuild a saved %s chart for 7 days, then for 30 again",
    (kind) => {
      const { build, needsEvent } = template(kind);
      const event = needsEvent ? { event: "what's new" } : {};
      const saved = build({ days: 30, ...event });
      const week = rangedPanel(saved, 7);
      expect(week).toEqual(build({ days: 7, ...event }));
      expect(week === undefined ? undefined : rangedPanel(week, 30)).toEqual(
        saved,
      );
    },
  );

  it("leave the default dashboard's own queries unchanged", () => {
    const original = JSON.stringify(DEFAULT_INSIGHTS);
    const [perDay, top, errors] = DEFAULT_INSIGHTS.map(({ query }) =>
      rangedPanel(query, 90),
    );
    expect(perDay).toEqual(template("events-per-day").build({ days: 90 }));
    expect(top).toEqual(template("top-events").build({ days: 90 }));
    expect(errors).toMatchObject({
      source: { status: "active", dateRange: { date_from: "-90d" } },
    });
    expect(JSON.stringify(DEFAULT_INSIGHTS)).toBe(original);
  });

  it("leave a recordings chart with other settings alone", () => {
    const saved = template("recordings-per-day").build({ days: 30 });
    expect(
      saved.kind === "DataVisualizationNode"
        ? rangedPanel({ ...saved, display: "ActionsTable" }, 7)
        : saved,
    ).toBeUndefined();
  });

  it("keep a chart's explicit date when its range changes, as PostHog does", () => {
    const perDay = template("events-per-day").build({ days: 30 });
    if (perDay.kind !== "InsightVizNode") {
      throw new Error("Events per day is not a trend");
    }
    expect(
      rangedPanel(
        {
          ...perDay,
          source: {
            ...perDay.source,
            dateRange: { date_from: "-30d", explicitDate: true },
          },
        },
        7,
      )?.source,
    ).toMatchObject({ dateRange: { date_from: "-7d", explicitDate: true } });
  });

  it("reach a SQL chart that uses {filters}, keeping the name it was sent with", () => {
    expect(
      rangedPanel(sqlPanel("select count() from events where { filters }"), 7)
        ?.source,
    ).toEqual({
      kind: "HawkQLQuery",
      query: "select count() from events where { filters }",
      filters: { dateRange: { date_from: "-7d" } },
    });
  });

  it.each([
    "select count() from events",
    "select count() from events -- {filters}",
    "select count() from events /* {filters} */",
    "select '{filters}' from events",
  ])("leave %s alone", (query) => {
    expect(rangedPanel(sqlPanel(query), 7)).toBeUndefined();
  });
});
