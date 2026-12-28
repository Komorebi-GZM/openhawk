import type { Expr } from "../ast.ts";

const NULL_DEFAULTS: ReadonlySet<string> = new Set(["ifnull", "coalesce"]);

const asStored = (expr: Expr): Expr => {
  if (expr.kind === "field") {
    return { ...expr, stored: true };
  }
  if (expr.kind === "index") {
    return { ...expr, expr: asStored(expr.expr) };
  }
  return expr.kind === "call" && NULL_DEFAULTS.has(expr.name.toLowerCase())
    ? { ...expr, args: expr.args.map((arg) => asStored(arg)) }
    : expr;
};

export const firstStored = (args: readonly Expr[]): readonly Expr[] =>
  args.map((arg, index) => (index === 0 ? asStored(arg) : arg));
