import type { Call, Expr } from "../ast.ts";
import { aggregate, emptyOr, onlyWhen } from "./aggregates.ts";
import { withoutNaN } from "./compare.ts";
import { binary, call, cast, coalesce, constant, fail } from "./context.ts";
import type { Spec } from "./spec.ts";
import { caseWhen, need } from "./spec.ts";
import type { Lowered } from "./types.ts";
import { booleanAsInteger, isNumeric, lowered, ty } from "./types.ts";

const levelOf = (node: Call): number => {
  const [level, ...others] = node.params ?? [];
  const value = level?.kind === "constant" ? Number(level.value) : Number.NaN;
  return others.length === 0 &&
    level?.kind === "constant" &&
    (typeof level.value === "number" || typeof level.value === "bigint") &&
    value >= 0 &&
    value <= 1
    ? value
    : fail(
        "unsupported_syntax",
        `${node.name}() needs a constant level from 0 to 1, like ${node.name}(0.95)(…).`,
        node.position,
      );
};

const numbersOf = (name: string, value: Lowered): Lowered => {
  const number = booleanAsInteger(value);
  return isNumeric(number.ty) || number.ty.base === "null"
    ? { ...number, sql: cast(withoutNaN(number), "DOUBLE") }
    : fail("type_mismatch", `${name}() takes numbers; wrap text in toFloat().`);
};

const interpolated = (values: Expr, read: Expr, level: number): Expr => {
  const count = call("count", read);
  const sorted: Expr = {
    kind: "call",
    name: "array_agg",
    args: [values],
    distinct: false,
    orderBy: [{ expr: values, direction: "asc", nulls: "last" }],
  };
  const guarded = caseWhen(binary(">", count, constant(0n)), sorted);
  const index = binary("*", constant(level), binary("-", count, constant(1n)));
  const left = call("floor", index);
  const at = (offset: bigint): Expr => ({
    kind: "index",
    expr: guarded,
    index: binary("+", cast(left, "BIGINT"), constant(offset)),
  });
  return binary(
    "+",
    binary("*", at(1n), binary("-", binary("+", left, constant(1)), index)),
    coalesce(binary("*", at(2n), binary("-", index, left)), constant(0)),
  );
};

const valuesOf = (
  [, test]: readonly Lowered[],
  name: string,
  values: Lowered,
): Lowered => (test === undefined ? values : onlyWhen(name, values, test));

const EXACT: ReadonlyMap<number, string> = new Map([
  [0, "min"],
  [0.5, "median"],
  [1, "max"],
]);

const quantile = (
  args: readonly Lowered[],
  level: number,
  called: string,
): Lowered => {
  const read = need(args, 0);
  const values = valuesOf(args, called, numbersOf(called, read));
  const type = emptyOr(read.ty, ty("float"), "nan");
  const name = EXACT.get(level);
  return name === undefined
    ? {
        ...lowered(
          interpolated(
            values.sql,
            valuesOf(args, called, { ...read, sql: withoutNaN(read) }).sql,
            level,
          ),
          type,
          [values],
        ),
        aggregate: true,
      }
    : aggregate(name, [values], type);
};

const quantileSpec = (args: 1 | 2): Spec => ({
  min: args,
  max: args,
  aggregate: true,
  params: true,
  lower: (values, _lowering, node) =>
    quantile(values, levelOf(node), node.name),
});

const medianSpec = (args: 1 | 2): Spec => ({
  min: args,
  max: args,
  aggregate: true,
  lower: (values, _lowering, node) => quantile(values, 0.5, node.name),
});

export const QUANTILE_SPECS: Readonly<Record<string, Spec>> = {
  quantile: quantileSpec(1),
  quantileIf: quantileSpec(2),
  median: medianSpec(1),
  medianIf: medianSpec(2),
};
