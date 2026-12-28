import { ArrowDownIcon } from "@phosphor-icons/react";
import type {
  Header,
  Table as TanStackTable,
  TableOptions,
} from "@tanstack/react-table";
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
} from "@tanstack/react-table";
import { cn } from "cn";
import type { CSSProperties, MouseEvent, ReactNode } from "react";

declare module "@tanstack/react-table" {
  interface ColumnMeta<TData, TValue> {
    readonly width?: string;
    readonly align?: "start" | "end";
    readonly mono?: boolean;
    readonly row?: TData;
    readonly value?: TValue;
  }
}

const GHOST_ROWS = 6;
const GHOST_WIDTHS = [62, 48, 56, 70];

export const useDataTable = <Row,>({
  withPagination = false,
  ...options
}: Omit<TableOptions<Row>, "getCoreRowModel"> & {
  readonly withPagination?: boolean;
}) =>
  useReactTable({
    enableSorting: false,
    ...options,
    getCoreRowModel: getCoreRowModel(),
    ...(withPagination
      ? { getPaginationRowModel: getPaginationRowModel() }
      : {}),
  });

const ARIA_SORT = { asc: "ascending", desc: "descending" } as const;

const HeaderCell = <Row,>({
  header,
}: {
  readonly header: Header<Row, unknown>;
}) => {
  const { column } = header;
  const { meta } = column.columnDef;
  const sorted = column.getIsSorted();
  const label = (
    <span className="truncate">
      {header.isPlaceholder
        ? null
        : flexRender(column.columnDef.header, header.getContext())}
    </span>
  );
  return (
    <span
      role="columnheader"
      aria-sort={sorted === false ? undefined : ARIA_SORT[sorted]}
      className={cn(
        "o-th",
        !column.getCanSort() && "o-static",
        meta?.align === "end" && "o-num",
        "has-focus-visible:rounded-(--o-r-sm) has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-(--o-focus)",
      )}
    >
      {column.getCanSort() ? (
        <button
          type="button"
          className={cn(
            "flex h-full w-full min-w-0 cursor-pointer items-center gap-[inherit] outline-none",
            meta?.align === "end" && "flex-row-reverse",
          )}
          onClick={column.getToggleSortingHandler()}
        >
          {label}
          <ArrowDownIcon aria-hidden />
        </button>
      ) : (
        label
      )}
    </span>
  );
};

const openRow = (event: MouseEvent<HTMLElement>) => {
  if (
    event.target instanceof Element &&
    event.target.closest("a, button") === null
  ) {
    event.currentTarget
      .querySelector(".oh-row-link")
      ?.dispatchEvent(new globalThis.MouseEvent("click", event.nativeEvent));
  }
};

const Ghost = ({ end, at }: { readonly end: boolean; readonly at: number }) => (
  <span
    className="o-ghost"
    style={
      end
        ? { width: 32, marginLeft: "auto" }
        : { width: `${GHOST_WIDTHS[at % GHOST_WIDTHS.length] ?? 60}%` }
    }
  />
);

export const DataTable = <Row,>({
  table,
  label,
  isLoading = false,
  ghostRows = GHOST_ROWS,
  tall = false,
  stack = false,
  footer,
}: {
  readonly table: TanStackTable<Row>;
  readonly label: string;
  readonly isLoading?: boolean;
  readonly ghostRows?: number | undefined;
  readonly tall?: boolean;
  readonly stack?: boolean;
  readonly footer?: ReactNode;
}) => {
  const columns = table.getVisibleLeafColumns();
  const tracks = columns
    .map((column) => column.columnDef.meta?.width ?? "minmax(120px, 1fr)")
    .join(" ");
  const style: CSSProperties & Record<"--cols", string> = { "--cols": tracks };
  const cellClass = (meta: (typeof columns)[number]["columnDef"]["meta"]) =>
    cn(
      "o-cell",
      meta?.align === "end" && "o-num",
      meta?.mono === true && "oh-mono",
    );
  return (
    <>
      <div
        className={cn(
          "o-tbl",
          isLoading && "o-skeleton",
          tall && "oh-tall",
          stack && "oh-stack",
        )}
        role="table"
        aria-label={label}
        aria-busy={isLoading}
        style={style}
      >
        {table.getHeaderGroups().map((group) => (
          <div key={group.id} className="o-thead" role="row">
            {group.headers.map((header) => (
              <HeaderCell key={header.id} header={header} />
            ))}
          </div>
        ))}
        <div className="o-tbody" role="rowgroup">
          {isLoading
            ? Array.from({ length: ghostRows }, (_row, at) => (
                <div
                  key={at}
                  className="o-row o-row-static"
                  role="row"
                  aria-hidden
                >
                  {columns.map((column) => (
                    <span
                      key={column.id}
                      className={cellClass(column.columnDef.meta)}
                    >
                      <Ghost
                        end={column.columnDef.meta?.align === "end"}
                        at={at}
                      />
                    </span>
                  ))}
                </div>
              ))
            : table.getRowModel().rows.map((row) => (
                <div
                  key={row.id}
                  className="o-row"
                  role="row"
                  onClick={openRow}
                >
                  {row.getVisibleCells().map((cell) => (
                    <span
                      key={cell.id}
                      role="cell"
                      data-label={
                        stack &&
                        typeof cell.column.columnDef.header === "string"
                          ? cell.column.columnDef.header
                          : undefined
                      }
                      className={cellClass(cell.column.columnDef.meta)}
                    >
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext(),
                      )}
                    </span>
                  ))}
                </div>
              ))}
        </div>
      </div>
      {footer}
    </>
  );
};

export const cellText = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
};
