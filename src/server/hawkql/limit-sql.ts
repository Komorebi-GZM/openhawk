import type { Expr, Limit } from "./ast.ts";
import { internal } from "./errors.ts";

const MAX_PRINTED_LIMIT = 1_000_000n;

const boundedInteger = (expr: Expr, what: string): string => {
  if (
    expr.kind !== "constant" ||
    typeof expr.value !== "bigint" ||
    expr.value < 0n ||
    expr.value > MAX_PRINTED_LIMIT
  ) {
    throw internal(
      `${what} must be an integer constant in 0..${MAX_PRINTED_LIMIT}`,
    );
  }
  return expr.value.toString();
};

export const limitSql = (limit: Limit | undefined, top: boolean): string => {
  const offset =
    limit?.offset === undefined
      ? ""
      : ` OFFSET ${boundedInteger(limit.offset, "OFFSET")}`;
  if (limit?.count === undefined) {
    if (top) {
      throw internal("every statement needs an explicit LIMIT");
    }
    return offset;
  }
  return ` LIMIT ${boundedInteger(limit.count, "LIMIT")}${offset}`;
};
