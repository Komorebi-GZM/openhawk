import type { Dashboard, PanelQuery, Tile } from "@/client/api/dashboards";
import { panelQueryOf } from "@/client/api/dashboards";

import type { Range } from "../../shared/dashboard-ranges.ts";
import { DEFAULT_RANGE, RANGES } from "../../shared/dashboard-ranges.ts";
import { recordingsByDay } from "../../shared/recordings-by-day.ts";
import { usesFilters } from "./filters-placeholder.ts";
import { templateOf } from "./templates.ts";

export const savedRange = ({ filters }: Pick<Dashboard, "filters">) =>
  RANGES.find((days) => filters["date_from"] === `-${days}d`) ?? DEFAULT_RANGE;

export const rangedPanel = (
  saved: PanelQuery,
  days: Range,
): PanelQuery | undefined => {
  const date_from = `-${days}d` as const;
  if (saved.kind === "DataTableNode") {
    const { source } = saved;
    return source.kind === "ErrorTrackingQuery"
      ? {
          ...saved,
          source: { ...source, dateRange: { ...source.dateRange, date_from } },
        }
      : undefined;
  }
  if (saved.kind === "InsightVizNode") {
    const { source } = saved;
    return {
      ...saved,
      source: { ...source, dateRange: { ...source.dateRange, date_from } },
    };
  }
  const { source } = saved;
  if (templateOf(saved)?.kind === "recordings-per-day") {
    return { ...saved, source: { ...source, query: recordingsByDay(days) } };
  }
  return usesFilters(source.query)
    ? {
        ...saved,
        source: {
          ...source,
          filters: { ...source.filters, dateRange: { date_from } },
        },
      }
    : undefined;
};

export const tileQuery = (tile: Tile, days: Range) => {
  const saved = panelQueryOf(tile.insight.query);
  const shown =
    saved === undefined ? undefined : (rangedPanel(saved, days) ?? saved);
  return { saved, shown };
};
