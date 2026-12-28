import type { Alias, Expr, LimitBy, OrderExpr, Select } from "../ast.ts";
import type { Engine } from "../printer.ts";
import type { CompileState, Scope } from "./context.ts";
import { and, binary, constant, fail, fresh } from "./context.ts";
import { guardedWindow } from "./guards.ts";
import { noInSubquery } from "./in-subquery.ts";
import { checkedLimit } from "./select-parts.ts";
import type { Lowered } from "./types.ts";

const RANK = "r0";

export const limitKeys = (
  select: Select,
  lower: (expr: Expr) => Lowered,
  orderValues: readonly Lowered[],
): readonly Lowered[] => {
  if (select.limitBy === undefined) {
    return [];
  }
  if (select.distinct) {
    return fail(
      "unsupported_syntax",
      "SELECT DISTINCT with LIMIT … BY isn't supported; use a subquery.",
    );
  }
  if (orderValues.some((value) => value.window)) {
    return fail(
      "unsupported_syntax",
      "LIMIT … BY with a window function in ORDER BY isn't supported; use a subquery.",
    );
  }
  return select.limitBy.keys.map((key) => {
    const value = noInSubquery(lower(key), "LIMIT … BY");
    return value.window ||
      (value.sql.kind === "constant" && key.kind !== "field")
      ? fail("unsupported_syntax", "LIMIT … BY takes columns or expressions.")
      : value;
  });
};

const countOf = (expr: Expr | undefined): bigint =>
  expr?.kind === "constant" && typeof expr.value === "bigint" ? expr.value : 0n;

const limitedBy = (
  state: CompileState,
  scope: Scope,
  query: Select,
  limitBy: LimitBy | undefined,
  keys: readonly Lowered[],
): Select => {
  if (limitBy === undefined) {
    return query;
  }
  const checked = checkedLimit(limitBy.limit);
  const skipped = countOf(checked?.offset);
  const { ctes, limit, orderBy, ...grouped } = query;
  const alias = fresh(state, "t");
  const ref = (name: string): Expr => ({
    kind: "columnRef",
    relation: alias,
    name,
  });
  const rank: Expr = {
    kind: "call",
    name: "row_number",
    args: [],
    distinct: false,
    over: guardedWindow(state, scope, {
      partitionBy: keys.map((key) => key.sql),
      orderBy,
    }),
  };
  return {
    kind: "select",
    ctes,
    distinct: false,
    columns: query.columns.map((column): Expr => {
      if (column.kind === "hidden") {
        return { kind: "hidden", name: column.name, expr: ref(column.name) };
      }
      return column.kind === "alias"
        ? { kind: "alias", alias: column.alias, expr: ref(column.alias) }
        : column;
    }),
    from: {
      kind: "subqueryRelation",
      alias,
      query: {
        ...grouped,
        ctes: [],
        orderBy: [],
        columns: [
          ...query.columns,
          { kind: "alias", expr: rank, alias: RANK },
          ...orderBy.map(({ expr }, index): Alias => ({
            kind: "alias",
            expr,
            alias: `s${index}`,
          })),
        ],
      },
    },
    where: and(
      binary(">", ref(RANK), constant(skipped)),
      binary("<=", ref(RANK), constant(skipped + countOf(checked?.count))),
    ),
    orderBy: orderBy.map(({ direction, nulls }, index): OrderExpr => ({
      expr: ref(`s${index}`),
      direction,
      nulls: nulls ?? "last",
    })),
    ...(limit === undefined ? {} : { limit }),
  };
};

const keptToOneRow = (
  { filtersBelowAggregates }: Engine,
  query: Select,
): Select =>
  filtersBelowAggregates === true &&
  query.groupBy === undefined &&
  query.limit?.count === undefined
    ? { ...query, limit: { ...query.limit, count: constant(1n) } }
    : query;

interface Level {
  readonly aggregating: boolean;
  readonly keys: readonly Lowered[];
}

export const withLimits =
  (
    state: CompileState,
    scope: Scope,
    { limitBy }: Select,
    { aggregating, keys }: Level,
  ) =>
  (query: Select): Select =>
    limitedBy(
      state,
      scope,
      aggregating ? keptToOneRow(state.env.engine, query) : query,
      limitBy,
      keys,
    );
