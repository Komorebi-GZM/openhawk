import type { Between, Expr } from "../ast.ts";
import { alignTimes, compareDays } from "./align-times.ts";
import { notArrays } from "./arrays.ts";
import { bareCompare, besideNaN, checkComparable } from "./compare.ts";
import { and, coalesce, constant, or } from "./context.ts";
import type { Lowering } from "./lower-expr.ts";
import type { Recur } from "./spec.ts";
import { isUtc } from "./timezone.ts";
import { typedConstants } from "./typed-constants.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

export const lowerBetween = (
  lowering: Lowering,
  expr: Between,
  read: Recur,
): Lowered => {
  const recur = notArrays("This comparison or operator", read);
  const { env } = lowering.state;
  const value = recur(expr.expr);
  const { negated } = expr;
  const utc = isUtc(env.timezone);
  const bound = (op: "<" | "<=" | ">" | ">=", limit: Lowered) => {
    const days = utc ? undefined : compareDays(env, op, value, limit);
    if (days !== undefined) {
      return days;
    }
    const [aligned, right] = typedConstants(...alignTimes(env, value, limit));
    const left = utc ? value : aligned;
    checkComparable(left, right);
    return { op, left, right };
  };
  const from = bound(negated ? "<" : ">=", recur(expr.low));
  const to = bound(negated ? ">" : "<=", recur(expr.high));
  const [low, high] = [from.right, to.right];
  const unaligned =
    from.left === value &&
    to.left === value &&
    [">=", "<"].includes(from.op) &&
    ["<=", ">"].includes(to.op);
  const apart = (negated ? or : and)(
    bareCompare(from.op, from.left.sql, low.sql),
    bareCompare(to.op, to.left.sql, high.sql),
  );
  const bare: Expr = unaligned
    ? {
        kind: "between",
        expr: value.sql,
        low: low.sql,
        high: high.sql,
        negated,
      }
    : apart;
  const sides = [value, from.left, low, to.left, high];
  const sure = besideNaN(bare, value, low, high);
  const nullable = sides.some((side) => side.ty.nullable);
  return lowered(
    nullable ? coalesce(sure, constant(false)) : sure,
    ty("boolean"),
    sides,
  );
};
