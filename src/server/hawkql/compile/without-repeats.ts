import type { SelectQuery } from "../ast.ts";
import type { RelationInfo } from "./context.ts";
import type { Lowered } from "./types.ts";

export const readsTotal = (
  relations: readonly Pick<RelationInfo, "columns">[],
  values: readonly (Lowered | undefined)[] = [],
): boolean =>
  values.some((value) => value?.fromTotal === true) ||
  relations.some(({ columns }) =>
    columns.some((column) => column.fromTotal === true),
  );

export const withoutRepeats = (query: SelectQuery): SelectQuery => {
  if (query.orderBy.length > 0 || query.limit !== undefined) {
    return query;
  }
  if (query.kind === "unionAll") {
    return {
      ...query,
      selects: query.selects.map((select) => withoutRepeats(select)),
    };
  }
  return query.groupBy === undefined ? { ...query, distinct: true } : query;
};
