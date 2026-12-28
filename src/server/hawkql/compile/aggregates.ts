import type { Expr, OrderExpr } from "../ast.ts";
import { withoutNaN } from "./compare.ts";
import { call, coalesce, constant, fail, isNull } from "./context.ts";
import type { Lowering } from "./lower-expr.ts";
import type { Spec } from "./spec.ts";
import { caseWhen, conditionOf, need } from "./spec.ts";
import type { Lowered, Ty } from "./types.ts";
import { booleanAsInteger, isNumeric, lowered, ty } from "./types.ts";

export const aggregate = (
  name: string,
  args: readonly Lowered[],
  type: Ty,
  distinct = false,
): Lowered => ({
  ...lowered(
    { kind: "call", name, args: args.map((arg) => arg.sql), distinct },
    type,
    args,
  ),
  aggregate: true,
});

export const emptyOr = (
  value: Ty,
  type: Ty,
  whenEmpty: "default" | "nan",
): Ty => ({
  ...type,
  nullable: true,
  ...(value.nullable ? {} : { whenEmpty }),
});

const sumOf = (read: Lowered, test?: Lowered): Lowered => {
  const value = booleanAsInteger(read);
  if (!isNumeric(value.ty) && value.ty.base !== "null") {
    return fail("type_mismatch", "sum() takes numbers.");
  }
  const input =
    test === undefined
      ? value
      : { ...value, sql: caseWhen(conditionOf("sumIf()", test), value.sql) };
  const type = ty(value.ty.base, value.ty.nullable);
  const summed = aggregate("sum", [input], type);
  if (value.ty.nullable) {
    return summed;
  }
  return {
    ...summed,
    sql: coalesce(
      summed.sql,
      value.ty.base === "float" ? constant(0) : constant(0n),
    ),
    ty: { ...summed.ty, nullable: false },
  };
};

const extremum = (
  name: "min" | "max",
  value: Lowered,
  test?: Lowered,
): Lowered => {
  const input =
    test === undefined
      ? value.sql
      : caseWhen(conditionOf(`${name}If()`, test), value.sql);
  if (value.ty.base === "boolean") {
    return aggregate(
      name === "max" ? "bool_or" : "bool_and",
      [{ ...value, sql: input }],
      emptyOr(value.ty, value.ty, "default"),
    );
  }
  return aggregate(
    name,
    [{ ...value, sql: input }],
    emptyOr(value.ty, value.ty, "default"),
  );
};

export const numberOrNaN = (
  value: Lowered,
  extreme: (input: Expr) => Expr,
  largest: (input: Expr) => Expr,
): Expr =>
  value.ty.maybeNaN === true
    ? coalesce(extreme(withoutNaN(value)), largest(value.sql))
    : extreme(value.sql);

const numberExtremum = (
  name: "min" | "max",
  value: Lowered,
  test?: Lowered,
): Lowered => {
  const over = (which: "min" | "max") => (sql: Expr) =>
    extremum(which, { ...value, sql }, test).sql;
  return {
    ...extremum(name, value, test),
    sql: numberOrNaN(value, over(name), over("max")),
  };
};

const argExtremum = (
  which: "max" | "min",
  value: Lowered,
  by: Lowered,
  lowering: Lowering,
): Lowered => {
  const { state, scope } = lowering;
  const uuids = scope.relations
    .filter((relation) => relation.events !== undefined)
    .map((relation): OrderExpr => {
      state.physical.add("uuid");
      return {
        expr: { kind: "columnRef", relation: relation.alias, name: "uuid" },
        direction: "asc",
        nulls: "first",
      };
    });
  const kept: Expr = by.ty.nullable
    ? {
        kind: "case",
        whens: [{ condition: isNull(by.sql), result: constant(null) }],
        otherwise: value.sql,
      }
    : value.sql;
  const keys: OrderExpr[] =
    by.sql.kind === "constant"
      ? []
      : [
          {
            expr: withoutNaN(by),
            direction: which === "max" ? "asc" : "desc",
            nulls: "first",
          },
        ];
  const order: OrderExpr[] = [
    { expr: isNull(kept, true), direction: "asc" },
    ...keys,
    ...uuids,
    { expr: kept, direction: "asc", nulls: "first" },
  ];
  return {
    ...lowered(
      {
        kind: "call",
        name: "last_ordered",
        args: [kept],
        distinct: false,
        orderBy: order,
      },
      emptyOr(value.ty, value.ty, "default"),
      [value, by],
    ),
    aggregate: true,
  };
};

export const onlyWhen = (
  name: string,
  value: Lowered,
  test: Lowered,
): Lowered => ({
  ...value,
  sql: caseWhen(conditionOf(`${name}()`, test), value.sql),
  ty: { ...value.ty, nullable: true },
  aggregate: value.aggregate || test.aggregate,
  window: value.window || test.window,
});

const averaged = (name: string, value: Lowered): Lowered =>
  value.ty.base === "string" || value.ty.base === "json"
    ? fail("type_mismatch", `${name}() takes numbers; use toFloat() for text.`)
    : booleanAsInteger(value);

const uniqueIf = (name: string): Spec => ({
  min: 2,
  max: 2,
  aggregate: true,
  lower: (args) =>
    aggregate(
      "count",
      [onlyWhen(name, need(args, 0), need(args, 1))],
      ty("integer"),
      true,
    ),
});

const argExtremumIf = (which: "max" | "min", name: string): Spec => ({
  min: 3,
  max: 3,
  aggregate: true,
  lower: (args, lowering) =>
    argExtremum(
      which,
      need(args, 0),
      onlyWhen(name, need(args, 1), need(args, 2)),
      lowering,
    ),
});

export const AGGREGATE_SPECS: Readonly<Record<string, Spec>> = {
  count: {
    min: 0,
    max: 1,
    aggregate: true,
    lower: (args, _lowering, node) =>
      args.length === 0
        ? {
            ...lowered(call("count", { kind: "star" }), ty("integer")),
            aggregate: true,
          }
        : aggregate("count", args, ty("integer"), node.distinct),
  },
  countIf: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) =>
      aggregate(
        "count",
        [
          {
            ...need(args, 0),
            sql: caseWhen(
              conditionOf("countIf()", need(args, 0)),
              constant(1n),
            ),
          },
        ],
        ty("integer"),
      ),
  },
  sum: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => sumOf(need(args, 0)),
  },
  sumIf: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args) => sumOf(need(args, 0), need(args, 1)),
  },
  avg: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) =>
      aggregate(
        "avg",
        [averaged("avg", need(args, 0))],
        emptyOr(need(args, 0).ty, ty("float"), "nan"),
      ),
  },
  avgIf: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args) =>
      aggregate(
        "avg",
        [onlyWhen("avgIf", averaged("avgIf", need(args, 0)), need(args, 1))],
        emptyOr(need(args, 0).ty, ty("float"), "nan"),
      ),
  },
  min: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => numberExtremum("min", need(args, 0)),
  },
  max: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => numberExtremum("max", need(args, 0)),
  },
  minIf: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args) => numberExtremum("min", need(args, 0), need(args, 1)),
  },
  maxIf: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args) => numberExtremum("max", need(args, 0), need(args, 1)),
  },
  any: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => extremum("max", need(args, 0)),
  },
  anyIf: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args) => ({
      ...extremum("max", onlyWhen("anyIf", need(args, 0), need(args, 1))),
      ty: emptyOr(need(args, 0).ty, need(args, 0).ty, "default"),
    }),
  },
  uniq: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => aggregate("count", args, ty("integer"), true),
  },
  uniqExact: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => aggregate("count", args, ty("integer"), true),
  },
  uniqIf: uniqueIf("uniqIf"),
  uniqExactIf: uniqueIf("uniqExactIf"),
  countDistinct: {
    min: 1,
    max: 1,
    aggregate: true,
    lower: (args) => aggregate("count", args, ty("integer"), true),
  },
  countDistinctIf: uniqueIf("countDistinctIf"),
  argMaxIf: argExtremumIf("max", "argMaxIf"),
  argMinIf: argExtremumIf("min", "argMinIf"),
  argMax: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args, lowering) =>
      argExtremum("max", need(args, 0), need(args, 1), lowering),
  },
  argMin: {
    min: 2,
    max: 2,
    aggregate: true,
    lower: (args, lowering) =>
      argExtremum("min", need(args, 0), need(args, 1), lowering),
  },
};
