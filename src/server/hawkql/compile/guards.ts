import { children } from "../ast-walk.ts";
import type { Node } from "../ast-walk.ts";
import type { Expr, OrderExpr, Select, WindowSpec } from "../ast.ts";
import type { CompileState, Scope } from "./context.ts";
import { binary, call, constant } from "./context.ts";
import { rowHidden } from "./hidden.ts";
import { caseWhen } from "./spec.ts";
import type { Lowered } from "./types.ts";

export interface Levels {
  readonly grouped: boolean;
  readonly limited: boolean;
  readonly guards: number;
}

export interface Level {
  readonly scope: Scope;
  readonly select: Select;
  readonly values: readonly Lowered[];
}

const NO_LEVELS: Levels = { grouped: false, limited: false, guards: 0 };

const levelsBelow = ({ relations: [first, ...others] }: Scope): Levels =>
  first?.sorted === undefined || others.length > 0
    ? NO_LEVELS
    : first.sorted.levels;

export const windowsIn = (values: readonly Lowered[]): WindowSpec[] => {
  const found: WindowSpec[] = [];
  const seen = new Set<Node>();
  const stack: Node[] = values.map((value) => value.sql).toReversed();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (seen.has(node) || node.kind === "select" || node.kind === "unionAll") {
      continue;
    }
    seen.add(node);
    if (node.kind === "call" && node.over !== undefined) {
      found.push(node.over);
    }
    stack.push(...children(node).toReversed());
  }
  return found;
};

const needsGuard = ({ grouped, limited }: Levels, keys: number): boolean =>
  grouped && limited && keys > 1;

const guarded = (
  state: CompileState,
  scope: Scope,
  { grouped, guards }: { readonly grouped: boolean; readonly guards: number },
  expr: Expr,
): Expr => {
  const { count } = rowHidden(state, scope.relations);
  const rows = grouped ? call("sum", count) : count;
  return caseWhen(binary(">=", rows, constant(BigInt(-guards))), expr);
};

export const guardedWindow = (
  state: CompileState,
  scope: Scope,
  { partitionBy, orderBy }: Pick<WindowSpec, "partitionBy" | "orderBy">,
): Pick<WindowSpec, "partitionBy" | "orderBy"> => {
  const below = levelsBelow(scope);
  if (!needsGuard(below, partitionBy.length + orderBy.length)) {
    return { partitionBy, orderBy };
  }
  const rows = { grouped: scope.aggregateLevel, guards: below.guards };
  const guard = (expr: Expr) => guarded(state, scope, rows, expr);
  return {
    partitionBy: partitionBy.map((key) => guard(key)),
    orderBy: orderBy.map((item, index) =>
      partitionBy.length === 0 && index === 0
        ? { ...item, expr: guard(item.expr) }
        : item,
    ),
  };
};

const withWindows = ({ scope, select, values }: Level): Levels => {
  const below = levelsBelow(scope);
  const windowed =
    select.limitBy !== undefined ||
    windowsIn(values).some(
      ({ partitionBy, orderBy }) =>
        partitionBy.length > 0 || orderBy.length > 1,
    );
  return windowed && below.grouped && below.limited
    ? { ...below, guards: below.guards + 1 }
    : below;
};

export const guardedOrder = (
  state: CompileState,
  level: Level,
  order: readonly OrderExpr[],
  { aggregating, hidden }: { aggregating: boolean; hidden: boolean },
): readonly OrderExpr[] => {
  const [first, ...rest] = order;
  const { scope, select } = level;
  const below = withWindows(level);
  if (
    first === undefined ||
    !needsGuard(below, order.length) ||
    (select.distinct && !hidden)
  ) {
    return order;
  }
  const { guards } = below;
  const grouped = aggregating || select.distinct;
  return [
    { ...first, expr: guarded(state, scope, { grouped, guards }, first.expr) },
    ...rest,
  ];
};

export const levelsOf = (
  query: Select,
  keys: number,
  level: Level | undefined,
): Levels => {
  const below = level === undefined ? NO_LEVELS : withWindows(level);
  return {
    grouped: query.groupBy !== undefined || below.grouped,
    limited:
      query.limit !== undefined ||
      level?.select.limitBy !== undefined ||
      below.limited,
    guards: below.guards + (needsGuard(below, keys) ? 1 : 0),
  };
};

export const levelsOfUnion = (
  members: readonly Levels[],
  limited: boolean,
): Levels => ({
  grouped: members.some((member) => member.grouped),
  limited: limited || members.some((member) => member.limited),
  guards: Math.max(0, ...members.map(({ guards }) => guards)),
});
