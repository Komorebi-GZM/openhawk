import type { Expr } from "../ast.ts";
import { binary, call, cast, constant, fail } from "./context.ts";
import type { Spec } from "./spec.ts";
import { need, plainCall, text } from "./spec.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

const HEX = constant("hex");

export const byteLength = (value: Expr): Expr =>
  call("int_div", call("length", call("encode", value, HEX)), constant(2n));

const wholeNumber = (
  name: string,
  what: string,
  value: Lowered,
  least: bigint,
): bigint => {
  const { sql } = value;
  return sql.kind === "constant" &&
    typeof sql.value === "bigint" &&
    sql.value >= least &&
    sql.value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? sql.value
    : fail(
        "unsupported_syntax",
        `${name}() needs a constant ${what} of ${least} or more.`,
      );
};

const CUT_START = "^([89ab][0-9a-f])+";
const CUT_END =
  "([cd][0-9a-f]|e[0-9a-f]([89ab][0-9a-f])?|f[0-9a-f]([89ab][0-9a-f])?([89ab][0-9a-f])?)$";

const wholeCharacters = (hex: Expr): Expr =>
  call(
    "regexp_replace",
    call("regexp_replace", hex, constant(CUT_START), constant("")),
    constant(CUT_END),
    constant(""),
  );

const substring = (args: readonly Lowered[]): Lowered => {
  const value = text(args, 0);
  const start = wholeNumber("substring", "start", need(args, 1), 1n);
  const length = wholeNumber("substring", "length", need(args, 2), 0n);
  const bytes = call(
    "substr",
    call("encode", cast(value.sql, "VARCHAR"), HEX),
    constant(start * 2n - 1n),
    constant(length * 2n),
  );
  return lowered(
    cast(call("decode", wholeCharacters(bytes), HEX), "VARCHAR"),
    ty("string", value.ty.nullable),
    [value],
  );
};

const position = (args: readonly Lowered[]): Lowered => {
  const [value, wanted] = [text(args, 0), text(args, 1)];
  const found = call("strpos", value.sql, wanted.sql);
  const before = call(
    "substr",
    cast(value.sql, "VARCHAR"),
    constant(1n),
    binary("-", found, constant(1n)),
  );
  return lowered(
    {
      kind: "case",
      whens: [
        {
          condition: binary(">", found, constant(0n)),
          result: binary("+", byteLength(before), constant(1n)),
        },
      ],
      otherwise: found,
    },
    ty("integer", value.ty.nullable || wanted.ty.nullable),
    args,
  );
};

const side = (name: "left" | "right"): Spec => ({
  min: 2,
  max: 2,
  lower: (args) => {
    const value = text(args, 0);
    const count = wholeNumber(name, "length", need(args, 1), 0n);
    return plainCall(name, () => ty("string", value.ty.nullable))([
      value,
      { ...need(args, 1), sql: constant(count) },
    ]);
  },
});

export const TEXT_SLICE_SPECS: Readonly<Record<string, Spec>> = {
  substring: { min: 3, max: 3, lower: substring },
  position: { min: 2, max: 2, lower: position },
  left: side("left"),
  right: side("right"),
};
