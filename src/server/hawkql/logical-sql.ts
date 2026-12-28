import type { Expr } from "./ast.ts";
import { internal } from "./errors.ts";

export const BINARY_SQL: Readonly<Record<string, string>> = {
  like: "LIKE",
  "not like": "NOT LIKE",
  ilike: "ILIKE",
  "not ilike": "NOT ILIKE",
  "is distinct from": "IS DISTINCT FROM",
  "is not distinct from": "IS NOT DISTINCT FROM",
};

const LOGICAL_LEAF = 64;

export const logicalSql = (
  op: Extract<Expr, { readonly kind: "logical" }>["op"],
  terms: readonly string[],
): string => {
  if (terms.length < 2) {
    throw internal("AND/OR needs at least two operands");
  }
  const operator = op === "and" ? " AND " : " OR ";
  if (terms.length <= LOGICAL_LEAF) {
    return `(${terms.join(operator)})`;
  }
  const middle = Math.ceil(terms.length / 2);
  return `(${logicalSql(op, terms.slice(0, middle))}${operator}${logicalSql(op, terms.slice(middle))})`;
};
