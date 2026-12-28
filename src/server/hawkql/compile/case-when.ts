import type { Case, Expr } from "../ast.ts";
import { alignSent } from "./align-times.ts";
import { checkFloat, compare } from "./compare.ts";
import { fail } from "./context.ts";
import type { CompileEnv } from "./context.ts";
import { booleanSides, checkBoolean } from "./property-booleans.ts";
import type { Recur } from "./spec.ts";
import { conditionOf } from "./spec.ts";
import { typedConstants } from "./typed-constants.ts";
import type { Lowered, Ty } from "./types.ts";
import { lowered, NULL_TY, unify } from "./types.ts";

const matches = (env: CompileEnv, subject: Lowered, value: Lowered): Expr => {
  const sides = typedConstants(...alignSent(env, subject, value));
  const [left, right] = booleanSides(...sides) ?? sides;
  checkBoolean(left, right);
  checkFloat(left, right);
  return compare("=", left, right);
};

export const lowerCase = (
  env: CompileEnv,
  expr: Case,
  recur: Recur,
): Lowered => {
  const subject = expr.subject === undefined ? undefined : recur(expr.subject);
  const whens = expr.whens.map((arm) => ({
    condition: recur(arm.condition),
    result: recur(arm.result),
  }));
  const otherwise =
    expr.otherwise === undefined ? undefined : recur(expr.otherwise);
  const [first, ...others] = [
    ...whens.map((arm) => arm.result.ty),
    otherwise?.ty ?? NULL_TY,
  ];
  let type: Ty | undefined = first;
  for (const result of others) {
    type = type === undefined ? undefined : unify(type, result);
  }
  if (type === undefined) {
    return fail(
      "type_mismatch",
      "CASE branches return different types; wrap them all in toString().",
    );
  }
  const parts = [
    ...(subject === undefined ? [] : [subject]),
    ...whens.flatMap((arm) => [arm.condition, arm.result]),
    ...(otherwise === undefined ? [] : [otherwise]),
  ];
  const sql: Expr = {
    kind: "case",
    whens: whens.map((arm) => ({
      condition:
        subject === undefined
          ? conditionOf("CASE WHEN", arm.condition)
          : matches(env, subject, arm.condition),
      result: arm.result.sql,
    })),
    ...(otherwise === undefined ? {} : { otherwise: otherwise.sql }),
  };
  return lowered(
    sql,
    { ...type, nullable: type.nullable || otherwise === undefined },
    parts,
  );
};
