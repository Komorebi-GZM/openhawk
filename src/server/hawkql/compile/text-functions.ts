import { Option } from "effect";

import { compileRe2 } from "../../lib/re2.ts";
import { arrayEmpty, arrayLength, arrayNotEmpty, isArray } from "./arrays.ts";
import { binary, call, constant, fail } from "./context.ts";
import { toText } from "./dates.ts";
import { typeDefault } from "./fields.ts";
import type { Spec } from "./spec.ts";
import { anyNullable, need, plainCall, text } from "./spec.ts";
import { byteLength } from "./text-slices.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = UPPER.toLowerCase();

const plainLetters = (from: string, to: string): Spec => ({
  min: 1,
  max: 1,
  lower: (args) => {
    const value = text(args, 0);
    return lowered(
      call("translate", value.sql, constant(from), constant(to)),
      ty("string", value.ty.nullable),
      [value],
    );
  },
});

const emptyText =
  (op: "=" | "!=") =>
  (args: readonly Lowered[]): Lowered => {
    const [first] = args;
    if (first !== undefined && isArray(first)) {
      return op === "=" ? arrayEmpty(first) : arrayNotEmpty(first);
    }
    const value = text(args, 0);
    return lowered(
      binary(op, value.sql, typeDefault(value.ty) ?? constant("")),
      ty("boolean", value.ty.nullable),
      args,
    );
  };

const textOf = (name: string, what: string, value: Lowered): string =>
  value.sql.kind === "constant" && typeof value.sql.value === "string"
    ? value.sql.value
    : fail("unsupported_syntax", `${name}() needs a constant ${what}.`);

const DIFFERS = /\\[\p{L}\p{N}]|\[\[|&&|--|~~/u;

const readable = Option.liftThrowable(
  (pattern: string) => new RegExp(pattern, "u"),
);

const matchesEmptyText = Option.liftThrowable((pattern: string) =>
  compileRe2(pattern).matcher("").find(),
);

const checkedPattern = (name: string, pattern: string): string =>
  Option.isNone(readable(pattern)) ||
  Option.getOrElse(matchesEmptyText(pattern), () => true) ||
  DIFFERS.test(pattern)
    ? fail(
        "unsupported_syntax",
        `${name}() doesn't support this pattern yet; use plain characters, [a-z] sets, groups and + or {n}, and a pattern that can't match empty text.`,
      )
    : pattern;

const replaceRegexp = (name: string, flags: readonly string[]): Spec => ({
  min: 3,
  max: 3,
  lower: (args) => {
    const value = text(args, 0);
    const pattern = checkedPattern(
      name,
      textOf(name, "pattern", need(args, 1)),
    );
    const replacement = textOf(name, "replacement", need(args, 2));
    if (/[$\\]/u.test(replacement)) {
      return fail(
        "unsupported_syntax",
        `${name}() doesn't support $ or a backslash in the replacement.`,
      );
    }
    return lowered(
      call(
        "regexp_replace",
        value.sql,
        constant(pattern.includes(".") ? `(?s)${pattern}` : pattern),
        constant(replacement),
        ...flags.map((flag) => constant(flag)),
      ),
      ty("string", value.ty.nullable),
      [value],
    );
  },
});

export const TEXT_SPECS: Readonly<Record<string, Spec>> = {
  lower: plainLetters(UPPER, LOWER),
  upper: plainLetters(LOWER, UPPER),
  lowerUTF8: {
    min: 1,
    max: 1,
    lower: (args) =>
      plainCall("lower", () => ty("string", anyNullable(args)))([
        text(args, 0),
      ]),
  },
  upperUTF8: {
    min: 1,
    max: 1,
    lower: (args) =>
      plainCall("upper", () => ty("string", anyNullable(args)))([
        text(args, 0),
      ]),
  },
  trim: {
    min: 1,
    max: 1,
    lower: (args) =>
      plainCall("trim", () => ty("string", anyNullable(args)))([text(args, 0)]),
  },
  length: {
    min: 1,
    max: 1,
    lower: (args) => {
      const [first] = args;
      if (first !== undefined && isArray(first)) {
        return arrayLength(first);
      }
      const value = text(args, 0);
      return lowered(
        byteLength(value.sql),
        ty("integer", value.ty.nullable),
        args,
      );
    },
  },
  empty: { min: 1, max: 1, lower: emptyText("=") },
  notEmpty: { min: 1, max: 1, lower: emptyText("!=") },
  lengthUTF8: {
    min: 1,
    max: 1,
    lower: (args) =>
      plainCall("length", () => ty("integer", anyNullable(args)))([
        text(args, 0),
      ]),
  },
  replaceAll: {
    min: 3,
    max: 3,
    lower: (args) =>
      plainCall("replace", () => ty("string", anyNullable(args)))([
        text(args, 0),
        text(args, 1),
        text(args, 2),
      ]),
  },
  replaceRegexpAll: replaceRegexp("replaceRegexpAll", ["g"]),
  replaceRegexpOne: replaceRegexp("replaceRegexpOne", []),
  match: {
    min: 2,
    max: 2,
    lower: (args) =>
      lowered(
        call(
          "regex_match",
          text(args, 0).sql,
          text(args, 1).sql,
          constant("s"),
        ),
        ty("boolean", anyNullable(args)),
        args,
      ),
  },
  startsWith: {
    min: 2,
    max: 2,
    lower: (args) =>
      plainCall("starts_with", () => ty("boolean", anyNullable(args)))([
        text(args, 0),
        text(args, 1),
      ]),
  },
  endsWith: {
    min: 2,
    max: 2,
    lower: (args) =>
      plainCall("ends_with", () => ty("boolean", anyNullable(args)))([
        text(args, 0),
        text(args, 1),
      ]),
  },
  concat: {
    min: 2,
    max: 99,
    lower: (args, lowering) =>
      lowered(
        call(
          "concat",
          ...args.map((arg) => toText(lowering.state.env, arg).sql),
        ),
        ty("string"),
        args,
      ),
  },
};
