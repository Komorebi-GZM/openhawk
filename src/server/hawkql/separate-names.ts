import type { Node } from "./ast-walk.ts";
import { children, wholeNumber } from "./ast-walk.ts";
import type { Expr, Select } from "./ast.ts";
import { tooComplex } from "./errors.ts";
import type { Printers } from "./printer.ts";

const TOTALS: ReadonlySet<string> = new Set(
  "count sum avg min max approx_distinct approx_percentile_cont approx_median median stddev variance bool_and bool_or array_agg string_agg last_ordered".split(
    " ",
  ),
);

const MOST_OF_ONE_NAME = 50;

const LEFT_OUT =
  /'(?:''|[^'])*'|"(?:""|[^"])*"|\b(?:TRY_)?CAST\(| AS [A-Z]+(?=\))| AT TIME ZONE '[^']*'|[()]/gu;

export const columnName = (sql: string): string =>
  sql.replaceAll(LEFT_OUT, (part) =>
    part.startsWith("'") || part.startsWith('"') ? part : "",
  );

const totalParts = (total: Expr): Expr[] =>
  total.kind === "call"
    ? [
        ...total.args,
        ...(total.orderBy ?? []).map(({ expr }) => expr),
        ...(total.filter === undefined ? [] : [total.filter]),
        ...(total.over?.partitionBy ?? []),
        ...(total.over?.orderBy ?? []).map(({ expr }) => expr),
      ]
    : [];

const totalsIn = (roots: readonly Expr[]): Expr[] => {
  const found: Expr[] = [];
  const seen = new Set<Node>();
  const stack: Node[] = [...roots];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (seen.has(node) || node.kind === "select" || node.kind === "unionAll") {
      continue;
    }
    seen.add(node);
    if (
      node.kind === "call" &&
      (node.over !== undefined || TOTALS.has(node.name))
    ) {
      found.push(node);
    }
    stack.push(...children(node));
  }
  return found;
};

const unaliased = (expr: Expr): Expr =>
  expr.kind === "alias" || expr.kind === "hidden" ? expr.expr : expr;

const keysOf = ({ groupBy, columns }: Select): readonly Expr[] => {
  const keys =
    groupBy?.kind === "groupingSets"
      ? groupBy.sets.flat()
      : (groupBy?.exprs ?? []);
  return keys.map((key) => {
    const position = wholeNumber(key);
    const column =
      position === undefined ? undefined : columns[Number(position) - 1];
    return column === undefined ? key : unaliased(column);
  });
};

const isLeaf = ({ kind }: Expr): boolean =>
  kind === "columnRef" || kind === "constant";

const sharedNames = (
  exprs: readonly Expr[],
  print: Printers["expr"],
): readonly (readonly (readonly [string, Expr])[])[] => {
  const names = new Map<string, (readonly [string, Expr])[]>();
  const seen = new Set<string>();
  for (const expr of exprs) {
    const text = print(expr);
    if (!seen.has(text)) {
      seen.add(text);
      const name = columnName(text);
      const same = names.get(name) ?? [];
      same.push([text, expr]);
      names.set(name, same);
    }
  }
  return [...names.values()].filter(({ length }) => length > 1);
};

const wrappersFor = (
  select: Select,
  print: Printers["expr"],
): ReadonlyMap<string, string> => {
  const totals = totalsIn([
    ...select.columns,
    ...(select.having === undefined ? [] : [select.having]),
    ...select.orderBy.map(({ expr }) => expr),
  ]);
  const clashing = [
    ...sharedNames(keysOf(select), print)
      .flat()
      .map(([, key]) => key),
    ...sharedNames(totals, print)
      .flat()
      .flatMap(([, total]) => totalParts(total)),
  ];
  const wrappers = new Map<string, string>();
  for (const same of sharedNames(clashing, print)) {
    if (same.length > MOST_OF_ONE_NAME) {
      return tooComplex();
    }
    const texts = same
      .filter(([, expr]) => !isLeaf(expr))
      .toSorted(([left], [right]) => left.length - right.length);
    const kept = texts.length < same.length ? 0 : 1;
    for (const [index, [text]] of texts.slice(kept).entries()) {
      wrappers.set(text, ", NULL".repeat(index + 1));
    }
  }
  return wrappers;
};

export const withSeparateNames = (
  select: Select,
  print: Printers,
  plain: (expr: Expr, print: Printers) => string,
): Printers => {
  if (print.engine.namesLeaveOutCasts !== true) {
    return print;
  }
  const wrappers = wrappersFor(select, print.expr);
  if (wrappers.size === 0) {
    return print;
  }
  const separate: Printers = {
    ...print,
    expr: (expr) => {
      const sql = plain(expr, separate);
      const more = isLeaf(expr) ? undefined : wrappers.get(print.expr(expr));
      return more === undefined ? sql : `coalesce(${sql}${more})`;
    },
  };
  return separate;
};
