import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { ColumnRef, Cte, Expr, Relation, SelectQuery } from "../ast.ts";
import type { Engine } from "../printer.ts";
import { fail } from "./context.ts";
import { checkTogether, printChecked } from "./expanded.ts";
import type { Lowered } from "./types.ts";

const columnsIn = (values: readonly Lowered[]): readonly ColumnRef[] => {
  const found: ColumnRef[] = [];
  const seen = new Set<Node>();
  const stack: Node[] = values.map((value) => value.sql);
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (seen.has(node) || node.kind === "subquery") {
      continue;
    }
    seen.add(node);
    if (node.kind === "columnRef") {
      found.push(node);
    }
    stack.push(...children(node));
  }
  return found;
};

const refuseOrder = (): never =>
  fail(
    "unsupported_syntax",
    "SELECT DISTINCT can only be ordered by what it selects; add the ORDER BY column to SELECT, or use GROUP BY with min() or max().",
  );

const sameColumn = (left: ColumnRef) => (right: ColumnRef) =>
  left.relation === right.relation && left.name === right.name;

const sourceOf = (
  relation: Relation | undefined,
  alias: string | undefined,
  ctes: readonly Cte[],
): SelectQuery | undefined => {
  switch (relation?.kind) {
    case "join": {
      return (
        sourceOf(relation.left, alias, ctes) ??
        (relation.join === "left"
          ? undefined
          : sourceOf(relation.right, alias, ctes))
      );
    }
    case "subqueryRelation": {
      return relation.alias === alias ? relation.query : undefined;
    }
    case "cteRef": {
      return relation.alias === alias
        ? ctes.find((cte) => cte.name === relation.name)?.query
        : undefined;
    }
    case "scoped":
    case "table":
    case undefined:
    default: {
      return undefined;
    }
  }
};

const onePerGroup = (
  source: SelectQuery | undefined,
  selected: ReadonlySet<string>,
  engine: Engine,
): boolean => {
  if (source?.kind !== "select" || source.groupBy?.kind !== "exprs") {
    return false;
  }
  const columns = source.columns.flatMap((column) =>
    column.kind === "alias" && selected.has(column.alias) ? [column.expr] : [],
  );
  checkTogether(columns, engine);
  const grouped = new Set(
    columns.map((column) => printChecked(column, engine)),
  );
  return source.groupBy.exprs.every(
    (key) => key.kind !== "constant" && grouped.has(printChecked(key, engine)),
  );
};

export const orderGroupKeys = (
  selected: readonly Lowered[],
  orderBy: readonly Lowered[],
  from: { readonly relation: Relation } | undefined,
  ctes: readonly Cte[],
  engine: Engine,
): readonly Expr[] => {
  if (engine.groupsOrderColumns !== true) {
    return [];
  }
  const read = columnsIn(selected);
  const plain = selected.flatMap(({ sql }) =>
    sql.kind === "columnRef" ? [sql] : [],
  );
  const added = columnsIn(orderBy).filter(
    (column) => !read.some(sameColumn(column)),
  );
  for (const { relation } of added) {
    const names = new Set(
      plain.filter((ref) => ref.relation === relation).map((ref) => ref.name),
    );
    if (!onePerGroup(sourceOf(from?.relation, relation, ctes), names, engine)) {
      return refuseOrder();
    }
  }
  return added;
};

const readsRawEvents = (
  relation: Relation | undefined,
  alias: string | undefined,
): boolean => {
  switch (relation?.kind) {
    case "scoped": {
      return relation.alias === alias;
    }
    case "subqueryRelation": {
      const { query } = relation;
      return (
        relation.alias === alias &&
        query.kind === "select" &&
        query.from?.kind === "scoped" &&
        query.groupBy === undefined &&
        !query.distinct
      );
    }
    case "join": {
      return (
        readsRawEvents(relation.left, alias) ||
        readsRawEvents(relation.right, alias)
      );
    }
    case "cteRef":
    case "table":
    case undefined:
    default: {
      return false;
    }
  }
};

export const checkDistinctOrder = (
  deduped: boolean,
  selected: readonly Lowered[],
  orderBy: readonly Lowered[],
  from: { readonly relation: Relation } | undefined,
): void => {
  if (!deduped) {
    return;
  }
  if (orderBy.some((value) => value.window)) {
    fail(
      "unsupported_syntax",
      "SELECT DISTINCT with window functions isn't supported.",
    );
  }
  const read = columnsIn(selected);
  const unselected = columnsIn(orderBy).some(
    (column) =>
      readsRawEvents(from?.relation, column.relation) &&
      !read.some(sameColumn(column)),
  );
  if (unselected) {
    refuseOrder();
  }
};
