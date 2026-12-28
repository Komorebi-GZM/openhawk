import type { ColumnDef } from "@tanstack/react-table";
import type { ReactNode } from "react";
import { useMemo } from "react";

import { RelativeTime } from "@/client/components/Metadata";
import {
  cellText,
  DataTable,
  useDataTable,
} from "@/client/components/table/DataTable";
import type { Formatting } from "@/server/api/insight-query";

import { formatNumber, isNumberColumn, momentText, scaled } from "./format.ts";

type Row = Readonly<Record<string, unknown>>;

export interface PanelColumn {
  readonly column: string;
  readonly label?: string | undefined;
  readonly formatting?: Formatting | undefined;
  readonly relative?: boolean;
  readonly cell?: (row: Row) => ReactNode;
}

const cellOf = (
  value: unknown,
  { formatting, relative = false }: PanelColumn,
): ReactNode => {
  if (relative && typeof value === "string") {
    return <RelativeTime iso={value} />;
  }
  const moment = momentText(value);
  if (typeof value === "string" && moment !== undefined) {
    return (
      <time dateTime={value} title={value}>
        {moment}
      </time>
    );
  }
  return typeof value === "number"
    ? formatNumber(scaled(value, formatting), formatting, navigator.languages)
    : cellText(value);
};

export const PanelTable = ({
  rows,
  columns,
  tall = false,
}: {
  readonly rows: readonly Row[];
  readonly columns: readonly PanelColumn[];
  readonly tall?: boolean;
}) => {
  const defs = useMemo(
    () =>
      columns.map((column, at): ColumnDef<Row> => {
        const { column: key, label, relative = false } = column;
        return {
          id: `${at}-${key}`,
          header: label ?? key,
          ...(relative || isNumberColumn(rows.map((row) => row[key]))
            ? {
                meta: {
                  align: "end" as const,
                  width:
                    at === 0 ? "minmax(120px, max-content)" : "max-content",
                },
              }
            : { meta: { width: "minmax(88px, auto)" } }),
          cell: ({ row: { original } }) =>
            column.cell?.(original) ?? cellOf(original[key], column),
        };
      }),
    [columns, rows],
  );
  const data = useMemo(() => [...rows], [rows]);
  const table = useDataTable<Row>({ data, columns: defs });
  return <DataTable table={table} label="Panel rows" tall={tall} />;
};
