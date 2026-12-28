import type { Expr } from "../ast.ts";
import { binary, call, constant, fail } from "./context.ts";
import type { Spec } from "./spec.ts";
import { need, plainCall } from "./spec.ts";
import type { Lowered } from "./types.ts";
import { booleanAsInteger, isNumeric, lowered, ty } from "./types.ts";

const MAX_DIGITS = 15n;

type Round = (scaled: Expr) => Expr;

const digitsOf = (digits: Lowered | undefined): bigint => {
  if (digits === undefined) {
    return 0n;
  }
  const { sql } = digits;
  if (
    sql.kind !== "constant" ||
    typeof sql.value !== "bigint" ||
    sql.value > MAX_DIGITS ||
    sql.value < -MAX_DIGITS
  ) {
    return fail(
      "unsupported_syntax",
      `The number of decimal places must be a whole-number constant from -${MAX_DIGITS} to ${MAX_DIGITS}.`,
    );
  }
  return sql.value;
};

const halfToEven: Round = (scaled) =>
  binary("-", call("round", scaled), {
    kind: "case",
    subject: binary("%", scaled, constant(2)),
    whens: [
      { condition: constant(0.5), result: constant(1) },
      { condition: constant(-0.5), result: constant(-1) },
    ],
    otherwise: constant(0),
  });

const roundTo = (
  name: string,
  round: Round,
  value: Lowered,
  digits: bigint,
): Lowered => {
  if (value.ty.base === "null") {
    return value;
  }
  if (value.ty.base === "integer") {
    return digits >= 0n
      ? value
      : fail(
          "unsupported_syntax",
          `${name}() of a whole number to tens or hundreds isn't supported yet.`,
        );
  }
  if (value.ty.base !== "float") {
    return fail(
      "type_mismatch",
      `${name}() takes a number; wrap text in toFloat().`,
    );
  }
  const type = ty("float", value.ty.nullable);
  if (digits === 0n) {
    return lowered(round(value.sql), type, [value]);
  }
  const scale = constant(10 ** Number(digits < 0n ? -digits : digits));
  const [into, back] =
    digits > 0n ? (["*", "/"] as const) : (["/", "*"] as const);
  return lowered(
    binary(back, round(binary(into, value.sql, scale)), scale),
    type,
    [value],
  );
};

const spec = (name: string, round: Round): Spec => ({
  min: 1,
  max: 2,
  lower: (args) => roundTo(name, round, need(args, 0), digitsOf(args[1])),
});

const intDiv: Spec = {
  min: 2,
  max: 2,
  lower: (args) => {
    const [value, by] = [need(args, 0), need(args, 1)];
    if (value.ty.base !== "integer" || by.ty.base !== "integer") {
      return fail("type_mismatch", "intDiv() takes whole numbers.");
    }
    const divisor = by.sql.kind === "constant" ? by.sql.value : undefined;
    return typeof divisor === "bigint" && divisor > 0n
      ? lowered(call("int_div", value.sql, by.sql), value.ty, args)
      : fail(
          "unsupported_syntax",
          "intDiv() needs a constant divisor of 1 or more.",
        );
  },
};

export const ROUNDING_SPECS: Readonly<Record<string, Spec>> = {
  intDiv,
  abs: {
    min: 1,
    max: 1,
    lower: (args) => {
      const value = booleanAsInteger(need(args, 0));
      return isNumeric(value.ty) || ["null", "unknown"].includes(value.ty.base)
        ? plainCall("abs", () => value.ty)([value])
        : fail("type_mismatch", "abs() takes a number.");
    },
  },
  round: spec("round", halfToEven),
  floor: spec("floor", (scaled) => call("floor", scaled)),
  ceil: spec("ceil", (scaled) => call("ceil", scaled)),
};
