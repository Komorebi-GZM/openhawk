import { cellText } from "@/client/components/table/DataTable";
import type {
  ChartAxis,
  ChartSettings,
  Formatting,
} from "@/server/api/insight-query";

import { isNumberColumn, scaled } from "./format.ts";

type Row = Readonly<Record<string, unknown>>;

export interface Series {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly type: "line" | "bar" | "area";
  readonly axis: "left" | "right";
  readonly formatting: Formatting | null | undefined;
}

export interface Drawn {
  readonly series: readonly Series[];
  readonly points: readonly Readonly<Record<string, string | number | null>>[];
  readonly named: boolean;
  readonly cut: number | undefined;
}

export const CATEGORY = "category";
export const MAX_SERIES = 50;

const COLORS = [
  "var(--o-bar)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];
const HEX = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/iu;

export const safeColor = (color: string | null | undefined, at: number) =>
  typeof color === "string" && HEX.test(color)
    ? color
    : (COLORS[at % COLORS.length] ?? "var(--o-bar)");

const TIME = /^(?:\d{4}-\d{2}(?:-\d{2}(?:[ T].*)?)?|\d{1,2}:\d{2})$/u;

const isName = (value: unknown) =>
  typeof value === "string" && Number.isNaN(Number(value)) && !TIME.test(value);

const axesOf = (settings: ChartSettings, rows: readonly Row[]) => {
  const columns = Object.keys(rows[0] ?? {});
  const chosen = settings.yAxis ?? [];
  const measures: readonly ChartAxis[] =
    chosen.length > 0
      ? chosen
      : columns
          .filter(
            (column) =>
              column !== settings.xAxis?.column &&
              isNumberColumn(rows.map((row) => row[column])),
          )
          .map((column) => ({ column }));
  const x =
    settings.xAxis?.column ??
    columns.find((column) => !measures.some((each) => each.column === column));
  return { x, measures };
};

const numberOf = (value: unknown): number | null => {
  const number =
    value === null || value === undefined || value === ""
      ? Number.NaN
      : Number(value);
  return Number.isFinite(number) ? number : null;
};

const totalOf = (rows: readonly Row[], column: string): number | null => {
  let total: number | null = null;
  for (const row of rows) {
    const number = numberOf(row[column]);
    total = number === null ? total : (total ?? 0) + number;
  }
  return total;
};

const valueKey = (value: unknown) =>
  value === null || value === undefined ? null : cellText(value);

const valueName = (key: string | null) => {
  if (key === "") {
    return "(empty)";
  }
  return key ?? "(none)";
};

const largest = (
  rows: readonly Row[],
  split: string,
  measures: readonly ChartAxis[],
) => {
  const groups = Map.groupBy(rows, (row) => valueKey(row[split]));
  if (groups.size <= MAX_SERIES) {
    return { names: [...groups.keys()], cut: undefined };
  }
  const totals = [...groups].map(([name, group]) => {
    let total = 0;
    for (const { column } of measures) {
      total += totalOf(group, column) ?? 0;
    }
    return { name, total };
  });
  return {
    names: totals
      .toSorted((one, other) => other.total - one.total)
      .slice(0, MAX_SERIES)
      .map(({ name }) => name),
    cut: groups.size,
  };
};

export const drawnOf = (
  settings: ChartSettings,
  rows: readonly Row[],
  type: "line" | "bar",
): Drawn => {
  const { x, measures } = axesOf(settings, rows);
  const empty = settings.showNullsAsZero === true ? 0 : null;
  const split = settings.seriesBreakdownColumn ?? "";
  const { names, cut } =
    split === ""
      ? { names: [undefined], cut: undefined }
      : largest(rows, split, measures);
  const series = measures.flatMap(({ column, settings: own }, at) =>
    names.map((name, index) => {
      const display = own?.display;
      const shape = display?.displayType ?? "auto";
      const place = at * names.length + index;
      const measure = display?.label ?? column;
      const prefix = measures.length > 1 ? `${measure} - ` : "";
      return {
        column,
        name,
        key: `s${place}`,
        label: name === undefined ? measure : `${prefix}${valueName(name)}`,
        color: safeColor(name === undefined ? display?.color : null, place),
        type: shape === "auto" ? type : shape,
        axis: display?.yAxisPosition ?? "left",
        formatting: own?.formatting,
      };
    }),
  );
  const at = (row: Row) => (x === undefined ? "" : valueKey(row[x]));
  const point = (
    category: string | null,
    read: (each: (typeof series)[number]) => number | null,
  ) => {
    const values = new Map<string, string | number | null>([
      [CATEGORY, category ?? ""],
    ]);
    for (const each of series) {
      const value = read(each);
      values.set(
        each.key,
        value === null ? empty : scaled(value, each.formatting),
      );
    }
    return Object.fromEntries(values);
  };
  const points =
    split === ""
      ? rows.map((row) => point(at(row), ({ column }) => numberOf(row[column])))
      : [...Map.groupBy(rows, at)].map(([category, group]) => {
          const byName = Map.groupBy(group, (row) => valueKey(row[split]));
          return point(category, ({ column, name = null }) =>
            totalOf(byName.get(name) ?? [], column),
          );
        });
  return {
    series,
    points,
    named: x !== undefined && rows.some((row) => isName(row[x])),
    cut,
  };
};
