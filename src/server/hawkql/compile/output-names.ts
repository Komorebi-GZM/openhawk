import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { ColumnRef, Expr, GroupBy, OrderExpr } from "../ast.ts";
import type { Lowered } from "./types.ts";

const columnRefs = (roots: readonly Node[]): readonly ColumnRef[] => {
  const found: ColumnRef[] = [];
  const seen = new Set<Node>();
  const stack = [...roots];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (seen.has(node)) {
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

export const outputPrefix = (
  values: readonly Pick<Lowered, "sql">[],
  read: readonly Expr[],
  shortest = "c",
): string => {
  const refs = columnRefs(read);
  const clashes = (name: string, sql: Expr) =>
    refs.some(
      (ref) =>
        ref.name === name &&
        (sql.kind !== "columnRef" ||
          sql.relation !== ref.relation ||
          sql.name !== name),
    );
  let prefix = shortest;
  while (values.some(({ sql }, index) => clashes(`${prefix}${index}`, sql))) {
    prefix = `o${prefix}`;
  }
  return prefix;
};

export const selectPrefix = (
  values: readonly Lowered[],
  {
    orderBy,
    groupBy,
    keys,
    having,
  }: {
    readonly orderBy: readonly OrderExpr[];
    readonly groupBy: GroupBy | undefined;
    readonly keys: readonly Lowered[];
    readonly having: Lowered | undefined;
  },
): string => {
  const groups =
    groupBy?.kind === "groupingSets" ? groupBy.sets.flat() : groupBy?.exprs;
  return outputPrefix(values, [
    ...values.map(({ sql }) => sql),
    ...orderBy.map(({ expr }) => expr),
    ...(groups ?? []),
    ...keys.map(({ sql }) => sql),
    ...(having === undefined ? [] : [having.sql]),
  ]);
};
