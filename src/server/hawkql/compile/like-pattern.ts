import type { BinaryOp } from "../ast.ts";
import { call, constant, fail } from "./context.ts";
import type { Lowered } from "./types.ts";

export const LIKE_OPS: ReadonlySet<BinaryOp> = new Set<BinaryOp>([
  "like",
  "not like",
  "ilike",
  "not ilike",
]);

const BACKSLASHES = String.raw`(\\[\\%_])|(\\)`;
const DOUBLED = "$1$2$2";

export const likePattern = (pattern: Lowered): Lowered => {
  const { sql } = pattern;
  if (sql.kind !== "constant") {
    return {
      ...pattern,
      sql: call(
        "regexp_replace",
        sql,
        constant(BACKSLASHES),
        constant(DOUBLED),
        constant("g"),
      ),
    };
  }
  if (typeof sql.value !== "string") {
    return pattern;
  }
  const doubled = sql.value.replaceAll(new RegExp(BACKSLASHES, "gu"), DOUBLED);
  return /^(?:[^\\]|\\[^])*$/u.test(sql.value)
    ? { ...pattern, sql: constant(doubled) }
    : fail(
        "invalid_argument",
        String.raw`A LIKE pattern can't end in a single backslash; write '\\\\' to match one.`,
      );
};
