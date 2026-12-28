import type { FileMetaData } from "hyparquet";
import { writeComparator } from "icebird/src/compare.js";
import {
  computeColumnStats,
  resolveMetricsConfig,
} from "icebird/src/write/stats.js";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";

export type FileRow = Readonly<Record<string, unknown>>;

type TableSchema = TableMetadata["schemas"][number];
type Leaf = Pick<FileMetaData["schema"][number], "name" | "field_id">;
type Field = TableSchema["fields"][number];
type ColumnStats = ReturnType<typeof computeColumnStats>;

export interface FileStats {
  readonly add: (rows: readonly FileRow[]) => void;
  readonly done: () => ColumnStats;
}

const UNBOUNDED = new Set(["unknown", "variant", "geometry", "geography"]);

interface Column {
  readonly field: Field;
  readonly name: string;
  readonly compare: ((left: unknown, right: unknown) => number) | undefined;
  min: unknown;
  max: unknown;
}

export const currentSchema = (metadata: TableMetadata) =>
  metadata.schemas.find(
    (candidate) => candidate["schema-id"] === metadata["current-schema-id"],
  );

const typeName = ({ type }: Field) =>
  typeof type === "string" ? type : type.type;

const columnsOf = (schema: TableSchema, leaves: readonly Leaf[]) => {
  const byId = leaves.some((leaf) => leaf.field_id !== undefined);
  return schema.fields.flatMap((field): Column[] => {
    const leaf = leaves.find((candidate) =>
      byId ? candidate.field_id === field.id : candidate.name === field.name,
    );
    return leaf === undefined
      ? []
      : [
          {
            field,
            name: leaf.name,
            compare: UNBOUNDED.has(typeName(field))
              ? undefined
              : writeComparator(field.type),
            min: undefined,
            max: undefined,
          },
        ];
  });
};

const addCounts = (
  into: Record<number, bigint>,
  from: Readonly<Record<number, bigint>>,
) => {
  for (const [id, count] of Object.entries(from)) {
    into[Number(id)] = (into[Number(id)] ?? 0n) + count;
  }
};

const widen = (column: Column, value: unknown) => {
  const { compare } = column;
  if (
    compare === undefined ||
    value === null ||
    value === undefined ||
    Number.isNaN(value)
  ) {
    return;
  }
  if (column.min === undefined || compare(value, column.min) < 0) {
    column.min = value;
  }
  if (column.max === undefined || compare(value, column.max) > 0) {
    column.max = value;
  }
};

export const fileStats = (
  metadata: TableMetadata,
  schema: TableSchema,
  leaves: readonly Leaf[],
): FileStats => {
  const metrics = resolveMetricsConfig(metadata, schema);
  const columns = columnsOf(schema, leaves);
  const written = { ...schema, fields: columns.map(({ field }) => field) };
  const counts: ColumnStats = {
    value_counts: {},
    null_value_counts: {},
    nan_value_counts: {},
    lower_bounds: {},
    upper_bounds: {},
  };
  const project = (pick: (column: Column) => unknown) =>
    Object.fromEntries(
      columns.map((column) => [column.field.name, pick(column)]),
    );
  return {
    add: (rows) => {
      const group = computeColumnStats(
        rows.map((row) => project(({ name }) => row[name])),
        written,
        metrics,
      );
      addCounts(counts.value_counts, group.value_counts);
      addCounts(counts.null_value_counts, group.null_value_counts);
      addCounts(counts.nan_value_counts, group.nan_value_counts);
      for (const row of rows) {
        for (const column of columns) {
          widen(column, row[column.name]);
        }
      }
    },
    done: () => {
      const extremes = computeColumnStats(
        [project(({ min }) => min), project(({ max }) => max)],
        written,
        metrics,
      );
      return {
        ...counts,
        lower_bounds: extremes.lower_bounds,
        upper_bounds: extremes.upper_bounds,
      };
    },
  };
};
