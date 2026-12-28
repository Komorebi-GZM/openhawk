import { Equal } from "effect";

import type { PanelQuery } from "@/client/api/dashboards";

import { TOP_EVENTS } from "../../event-counts/event-counts.ts";
import { OPEN_ERRORS, trendsInsight } from "../../server/api/insight-query.ts";
import {
  recordingsByDay,
  recordingWindow,
} from "../../shared/recordings-by-day.ts";

export interface PanelOptions {
  readonly event?: string;
  readonly days?: number | undefined;
}

export interface Example {
  readonly shape: "line" | "bars" | "list" | "number";
  readonly values: readonly number[];
}

export interface PanelTemplate {
  readonly kind: string;
  readonly name: string;
  readonly example: Example;
  readonly options: readonly (keyof PanelOptions)[];
  readonly needsEvent: boolean;
  readonly title: (options: PanelOptions) => string;
  readonly build: (options: PanelOptions) => PanelQuery;
}

const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;

const daysOf = (options: PanelOptions): number =>
  Math.min(Math.max(Math.trunc(options.days ?? DEFAULT_DAYS), 1), 365);

const eventOf = ({ event = "" }: PanelOptions): string | null =>
  event === "" ? null : event;

const ROWS_OF = "{filters}";

const sqlChart = (
  options: PanelOptions,
  text: string,
  display: "ActionsLineGraph" | "ActionsBar",
  [x, y, label]: readonly [string, string, string],
): PanelQuery => ({
  kind: "DataVisualizationNode",
  source: {
    kind: "HogQLQuery",
    query: text,
    ...(text.includes(ROWS_OF)
      ? { filters: { dateRange: { date_from: `-${daysOf(options)}d` } } }
      : {}),
  },
  display,
  chartSettings: {
    xAxis: { column: x },
    yAxis: [{ column: y, settings: { display: { label } } }],
  },
});

const topPageviews = (options: PanelOptions, property: string) =>
  sqlChart(
    options,
    `select ${property} as label, count() as value
from events
where ${ROWS_OF}
  and event = '$pageview'
  and ${property} is not null
group by label
order by value desc
limit ${TOP_EVENTS}`,
    "ActionsBar",
    ["label", "value", "Page views"],
  );

export const TEMPLATES: readonly PanelTemplate[] = [
  {
    kind: "events-per-day",
    name: "Events per day",
    example: { shape: "line", values: [30, 45, 38, 62, 55, 80, 72] },
    options: ["event", "days"],
    needsEvent: false,
    title: (options) =>
      options.event === undefined || options.event === ""
        ? "Events per day"
        : `${options.event} per day`,
    build: (options) =>
      trendsInsight("ActionsLineGraph", daysOf(options), eventOf(options)),
  },
  {
    kind: "top-events",
    name: "Top events",
    example: { shape: "bars", values: [95, 62, 38, 20] },
    options: ["days"],
    needsEvent: false,
    title: () => "Top events",
    build: (options) => trendsInsight("ActionsBarValue", daysOf(options)),
  },
  {
    kind: "unique-users",
    name: "Unique users",
    example: { shape: "line", values: [22, 28, 40, 44, 58, 63, 84] },
    options: ["days"],
    needsEvent: false,
    title: () => "Unique users",
    build: (options) =>
      sqlChart(
        options,
        `select toDate(timestamp) as day, count(distinct person_id) as value
from events
where ${ROWS_OF}
group by day
order by day`,
        "ActionsLineGraph",
        ["day", "value", "People"],
      ),
  },
  {
    kind: "open-errors",
    name: "Open errors",
    example: { shape: "list", values: [70, 48, 60] },
    options: [],
    needsEvent: false,
    title: () => "Open errors",
    build: () => OPEN_ERRORS,
  },
  {
    kind: "recordings-per-day",
    name: "Recordings per day",
    example: { shape: "line", values: [60, 35, 70, 42, 78, 50, 66] },
    options: ["days"],
    needsEvent: false,
    title: () => "Recordings per day",
    build: (options) =>
      sqlChart(options, recordingsByDay(daysOf(options)), "ActionsLineGraph", [
        "day",
        "value",
        "Recordings",
      ]),
  },
  {
    kind: "event-count",
    name: "Count of one event",
    example: { shape: "number", values: [] },
    options: ["event", "days"],
    needsEvent: true,
    title: (options) => options.event ?? "Events",
    build: (options) =>
      trendsInsight("BoldNumber", daysOf(options), eventOf(options)),
  },
  {
    kind: "top-pages",
    name: "Top pages",
    example: { shape: "bars", values: [88, 74, 52, 40] },
    options: ["days"],
    needsEvent: false,
    title: () => "Top pages",
    build: (options) => topPageviews(options, "properties.$pathname"),
  },
  {
    kind: "browsers",
    name: "Browsers",
    example: { shape: "bars", values: [90, 34, 22, 10] },
    options: ["days"],
    needsEvent: false,
    title: () => "Browsers",
    build: (options) => topPageviews(options, "properties.$browser"),
  },
];

export const defaultOptions = (template: PanelTemplate): PanelOptions => ({
  ...(template.options.includes("days") ? { days: DEFAULT_DAYS } : {}),
  ...(template.needsEvent ? { event: "$pageview" } : {}),
});

const DAYS = /^-(?<days>\d+)d$/u;

const daysIn = (dateFrom: string | null | undefined): number | undefined => {
  const days = DAYS.exec(dateFrom ?? "")?.groups?.["days"];
  return days === undefined ? undefined : Number(days);
};

const optionsIn = (query: PanelQuery): PanelOptions => {
  if (query.kind === "DataTableNode") {
    return {};
  }
  if (query.kind === "InsightVizNode") {
    const [{ event }] = query.source.series;
    return {
      days: daysIn(query.source.dateRange.date_from),
      ...(event === null ? {} : { event }),
    };
  }
  return {
    days:
      daysIn(query.source.filters?.dateRange?.date_from) ??
      recordingWindow(query.source.query),
  };
};

export const templateOf = (query: PanelQuery): PanelTemplate | undefined => {
  const options = optionsIn(query);
  return TEMPLATES.find(({ build }) => Equal.equals(build(options), query));
};

const DAILY_SQL = new Set(["unique-users", "recordings-per-day"]);

export const everyDay = (
  query: PanelQuery,
  rows: readonly Readonly<Record<string, unknown>>[],
  today: string,
): readonly Readonly<Record<string, unknown>>[] => {
  if (rows.length === 0 || !DAILY_SQL.has(templateOf(query)?.kind ?? "")) {
    return rows;
  }
  const last = Date.parse(today);
  const counted = new Map(rows.map((row) => [row["day"], row]));
  const days = daysOf(optionsIn(query));
  return Array.from({ length: days + 1 }, (_unused, index) => {
    const day = new Date(last - (days - index) * DAY_MS)
      .toISOString()
      .slice(0, 10);
    return counted.get(day) ?? { day, value: 0 };
  });
};
