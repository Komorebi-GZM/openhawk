import type { Node } from "./ast-walk.ts";
import { children } from "./ast-walk.ts";
import type { Expr } from "./ast.ts";
import { logicalSql } from "./logical-sql.ts";
import type { Printers } from "./printer.ts";

const canFail = (node: Node): boolean =>
  (node.kind === "cast" && node.canFail === true) ||
  (node.kind === "binary" &&
    node.op === "%" &&
    node.right.kind !== "constant") ||
  children(node).some((child) => canFail(child));

const readsQuery = (node: Node): boolean =>
  node.kind === "select" ||
  node.kind === "unionAll" ||
  children(node).some((child) => readsQuery(child));

const termsOf = (expr: Expr): readonly Expr[] =>
  expr.kind === "logical" && expr.op === "and"
    ? expr.exprs.flatMap((term) => termsOf(term))
    : [expr];

export const whereSql = (
  where: Expr,
  { engine, expr: print }: Printers,
): string => {
  const terms = termsOf(where);
  const own = terms.filter((term) => !readsQuery(term));
  const failing = own.filter((term) => canFail(term));
  const safe = own.filter((term) => !failing.includes(term));
  if (engine.plainWhere === true || failing.length === 0 || safe.length === 0) {
    return print(where);
  }
  const all = (some: readonly Expr[]) => {
    const [first, ...others] = some.map((term) => print(term));
    return first === undefined || others.length === 0
      ? (first ?? "")
      : logicalSql("and", [first, ...others]);
  };
  return `(${all(terms.filter((term) => !failing.includes(term)))} AND (CASE WHEN ${all(safe)} THEN (CASE WHEN ${all(failing)} THEN 1 ELSE 0 END) ELSE 0 END) = 1)`;
};
