import { constant, fail } from "./context.ts";
import { textConstant } from "./dates.ts";
import type { Lowered } from "./types.ts";
import { boolTy, lowered, ty } from "./types.ts";

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
const TRUE = /^(?:true|t|yes|y|on|enabled?|1)$/iu;
const FALSE = /^(?:false|f|no|n|off|disabled?|0)$/iu;

const like = (value: Lowered, other: Lowered): Lowered => {
  const text = textConstant(other);
  if (text === undefined) {
    return other;
  }
  if (value.ty.base === "float") {
    return NUMBER.test(text)
      ? lowered(constant(Number(text)), ty("float"))
      : fail(
          "type_mismatch",
          `Can't compare a number with '${text}'; use a number, or isNull() to find missing values.`,
        );
  }
  if (value.ty.base === "boolean" && value.ty.printsAsWord === true) {
    return TRUE.test(text) || FALSE.test(text)
      ? lowered(constant(TRUE.test(text)), boolTy())
      : fail(
          "type_mismatch",
          `Can't compare true or false with '${text}'; use true or false, or isNull() to find missing values.`,
        );
  }
  return other;
};

export const typedConstants = (
  left: Lowered,
  right: Lowered,
): readonly [Lowered, Lowered] => [like(right, left), like(left, right)];
