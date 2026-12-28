import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Expr, SelectQuery } from "../ast.ts";

const isFalse = (expr: Expr | undefined) =>
  expr?.kind === "constant" && expr.value === false;

export const conjuncts = (where: Expr | undefined): readonly Expr[] => {
  const seen = new Set<Expr>();
  const found: Expr[] = [];
  const stack = where === undefined ? [] : [where];
  for (let expr = stack.pop(); expr !== undefined; expr = stack.pop()) {
    if (!seen.has(expr)) {
      seen.add(expr);
      if (expr.kind === "logical" && expr.op === "and") {
        stack.push(...expr.exprs);
      } else if (
        expr.kind === "call" &&
        expr.name === "coalesce" &&
        expr.args.length === 2 &&
        isFalse(expr.args[1])
      ) {
        stack.push(...expr.args.slice(0, 1));
      } else {
        found.push(expr);
      }
    }
  }
  return found;
};

interface Read {
  readonly where?: Expr | undefined;
  readonly alias?: string;
}

const readsOf = (query: SelectQuery): readonly Read[] => {
  const seen = new Set<Node>();
  const reads: Read[] = [];
  const stack: Node[] = [query];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!seen.has(node)) {
      seen.add(node);
      for (const child of children(node)) {
        if (child.kind === "scoped") {
          reads.push(
            node.kind === "select" && node.from === child
              ? { where: node.where, alias: child.alias }
              : {},
          );
        }
        stack.push(child);
      }
    }
  }
  return reads;
};

const textOf = (expr: Expr) =>
  expr.kind === "constant" && typeof expr.value === "string"
    ? [expr.value]
    : [];

const eventsIn = (term: Expr, alias: string): readonly string[] => {
  const isEvent = (expr: Expr) =>
    expr.kind === "columnRef" &&
    expr.name === "event" &&
    expr.relation === alias;
  if (term.kind === "binary" && term.op === "=") {
    if (isEvent(term.left)) {
      return textOf(term.right);
    }
    return isEvent(term.right) ? textOf(term.left) : [];
  }
  if (
    term.kind !== "in" ||
    term.negated ||
    "kind" in term.list ||
    !isEvent(term.expr)
  ) {
    return [];
  }
  const names = term.list.flatMap(textOf);
  return names.length === term.list.length ? names : [];
};

export const namedEvents = (
  query: SelectQuery,
): { readonly events?: readonly string[] } => {
  const [read, ...others] = readsOf(query);
  const { alias, where } = read ?? {};
  const events =
    alias === undefined || others.length > 0
      ? undefined
      : conjuncts(where)
          .map((term) => eventsIn(term, alias))
          .find((names) => names.length > 0);
  return events === undefined ? {} : { events };
};
