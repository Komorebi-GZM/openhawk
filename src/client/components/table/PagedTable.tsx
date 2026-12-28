import type { ColumnDef, SortingState } from "@tanstack/react-table";
import { functionalUpdate } from "@tanstack/react-table";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { useMemo } from "react";

import { errorOf } from "@/client/api/atoms";
import type { Query } from "@/client/api/use-result";
import { dataOf } from "@/client/api/use-result";
import { QueryError } from "@/client/components/QueryState";
import type { PageOf, Paging } from "@/client/lib/search-params";

import { DataTable, useDataTable } from "./DataTable.tsx";
import { TablePagination } from "./TablePagination.tsx";

const NO_ROWS: readonly never[] = [];

export const PagedTable = <Row,>({
  label,
  query,
  columns,
  rowId,
  paging,
  pageParam,
  sizeParam,
  sorting,
  empty,
  renderError,
  ghostRows,
  tall = false,
}: {
  readonly label: string;
  readonly query: Query<PageOf<Row>>;
  readonly columns: readonly ColumnDef<Row>[];
  readonly rowId: (row: Row) => string;
  readonly paging: Paging;
  readonly pageParam?: string;
  readonly sizeParam?: string;
  readonly sorting?: {
    readonly state: SortingState;
    readonly onChange: (next: SortingState) => void;
  };
  readonly empty: ReactNode;
  readonly renderError?: (error: unknown) => ReactNode;
  readonly ghostRows?: number | undefined;
  readonly tall?: boolean;
}) => {
  const page = dataOf(query);
  const rows = page?.rows ?? NO_ROWS;
  const data = useMemo(() => [...rows], [rows]);
  const defs = useMemo(() => [...columns], [columns]);
  const table = useDataTable({
    data,
    columns: defs,
    getRowId: rowId,
    manualPagination: true,
    ...(sorting === undefined
      ? {}
      : {
          state: { sorting: sorting.state },
          enableSorting: true,
          enableSortingRemoval: false,
          enableMultiSort: false,
          manualSorting: true,
          sortDescFirst: true,
          onSortingChange: (updater) => {
            sorting.onChange(functionalUpdate(updater, sorting.state));
          },
        }),
  });
  const { result } = query;
  if (AsyncResult.isFailure(result) && !result.waiting) {
    const error = errorOf(result.cause);
    return (
      renderError?.(error) ?? <QueryError error={error} onRetry={query.retry} />
    );
  }
  if (
    AsyncResult.isSuccess(result) &&
    rows.length === 0 &&
    result.value.next === null &&
    paging.page === 1
  ) {
    return empty;
  }
  const loading = !AsyncResult.isSuccess(result);
  return (
    <DataTable
      table={table}
      label={label}
      tall={tall}
      stack
      isLoading={loading}
      ghostRows={ghostRows}
      footer={
        <TablePagination
          page={paging.page}
          size={paging.size}
          rows={rows.length}
          hasNext={(page?.next ?? null) !== null}
          isLoading={loading}
          {...(pageParam === undefined ? {} : { pageParam })}
          {...(sizeParam === undefined ? {} : { sizeParam })}
        />
      }
    />
  );
};
