import type { Expr, OrderExpr, Select, SelectQuery } from "../ast.ts";
import { printExpr } from "../printer.ts";
import { withoutNaN } from "./compare.ts";
import type { CompileEnv, CompileState, Column } from "./context.ts";
import { call, cast, coalesce, constant, fail, fresh } from "./context.ts";
import type { PackBase, PackPlan, PackSort } from "./pack-plan.ts";
import {
  ELEMENT_SEPARATOR,
  FIELD_SEPARATOR,
  LIST_MARKS,
  NULL_FIELD,
  PACK_BUCKETS,
  PACKED_TIMES,
} from "./pack-plan.ts";
import { statementRangeOf } from "./reference-range.ts";
import type { LoweredQuery } from "./relations.ts";
import type { Compiled } from "./statement.ts";
import {
  earlyOf,
  lowerStatement,
  personColumnsOf,
  printStatement,
} from "./statement.ts";
import type { Ty } from "./types.ts";
import { ty } from "./types.ts";

export type { PackBase, PackPlan, PackSort } from "./pack-plan.ts";
export { ELEMENT_SEPARATOR, FIELD_SEPARATOR, NULL_FIELD } from "./pack-plan.ts";

const PACKABLE: ReadonlySet<string> = new Set([
  "string",
  "integer",
  "float",
  "boolean",
  "datetime",
  "date",
  "array",
]);

const isPackBase = (base: string): base is PackBase => PACKABLE.has(base);

const packBaseOf = ({ base, item }: Ty): PackBase | undefined => {
  if (base === "json") {
    return "string";
  }
  return isPackBase(base) && (base !== "array" || item?.base === "string")
    ? base
    : undefined;
};

const ref = (relation: string, name: string): Expr => ({
  kind: "columnRef",
  relation,
  name,
});

const packed = (value: Expr, base: PackBase): Expr => {
  if (base === "array") {
    const list = call(
      "concat",
      cast(coalesce(call("array_length", value), constant(0n)), "VARCHAR"),
      constant(FIELD_SEPARATOR),
      ...LIST_MARKS.map((mark) => call("array_text", value, constant(mark))),
    );
    return call("encode", list, constant("hex"));
  }
  const time = PACKED_TIMES[base];
  if (base !== "string" && time === undefined) {
    return cast(value, "VARCHAR");
  }
  const text =
    time === undefined ? value : call("format_time", value, constant(time));
  return call("encode", text, constant("hex"));
};

const field = (value: Expr, base: PackBase): Expr =>
  coalesce(packed(value, base), constant(NULL_FIELD));

export const tooManyRows = ({ engine }: CompileEnv) =>
  fail(
    "limit_too_large",
    `Results over ${engine.maxRows} rows need a single SELECT of text, number, date or boolean columns or lists of text, ordered by output column names if at all; otherwise use LIMIT ${engine.maxRows} or less.`,
  );

const columnNamed = (
  columns: readonly Column[],
  query: Select,
  name: string,
  sorted: Expr,
  { engine }: CompileEnv,
): number => {
  const wanted = printExpr(sorted, engine);
  return columns.findIndex(({ label, ty: type }, index) => {
    const column = query.columns[index];
    return (
      label === name &&
      column?.kind === "alias" &&
      printExpr(withoutNaN({ sql: column.expr, ty: type }), engine) === wanted
    );
  });
};

const sortsOf = (
  order: readonly OrderExpr[],
  { columns, query, sorted: { keys, order: printed } }: LoweredQuery,
  env: CompileEnv,
): PackSort[] => {
  if (order.length === 0) {
    return keys.map(({ name, direction, nulls = "last" }) => {
      const index = columns.findIndex(({ internal }) => internal === name);
      return index === -1 ? tooManyRows(env) : { index, direction, nulls };
    });
  }
  const indexes = new Map<string, number>();
  return order.map(({ expr, direction, nulls }, at) => {
    const sorted = printed[at];
    if (
      query.kind !== "select" ||
      sorted === undefined ||
      expr.kind !== "field" ||
      expr.chain.length !== 1
    ) {
      return tooManyRows(env);
    }
    const [name = ""] = expr.chain;
    const index =
      indexes.get(name) ?? columnNamed(columns, query, name, sorted.expr, env);
    if (index === -1 || columns[index]?.ty.base === "array") {
      return tooManyRows(env);
    }
    indexes.set(name, index);
    return { index, direction, nulls: nulls ?? "last" };
  });
};

const packedColumns: readonly Column[] = [
  { internal: "c0", ty: ty("string"), label: "bucket" },
  { internal: "c1", ty: ty("string"), label: "packed" },
  { internal: "c2", ty: ty("integer"), label: "elements" },
];

export interface PackedCompiled {
  readonly compiled: Compiled;
  readonly plan: PackPlan;
  readonly state: CompileState;
  readonly outer: SelectQuery;
}

export type PackWindow = Pick<PackPlan, "limit" | "offset" | "probe">;

export const packStatement = (
  statement: Select,
  env: CompileEnv,
  window: PackWindow,
  statementRange?: Compiled["range"],
): PackedCompiled => {
  const { state, lowered } = lowerStatement(statement, env, statementRange);
  const bases = lowered.columns.map(
    (column) => packBaseOf(column.ty) ?? tooManyRows(env),
  );
  const rows = fresh(state, "t");
  const elements = fresh(state, "t");
  const parts = [
    ...lowered.columns.map((column, index) =>
      field(ref(rows, column.internal), bases[index] ?? "string"),
    ),
    ...["_p0", "_p1", "_n"].map((name) => field(ref(rows, name), "integer")),
  ];
  const element = call(
    "concat",
    ...parts.flatMap((part, index) =>
      index === 0 ? [part] : [constant(FIELD_SEPARATOR), part],
    ),
  );
  const middle: Select = {
    kind: "select",
    ctes: [],
    distinct: false,
    columns: [
      { kind: "alias", expr: element, alias: "e" },
      ...["_p0", "_p1", "_n"].map((name): Expr => ({
        kind: "alias",
        expr: ref(rows, name),
        alias: name,
      })),
    ],
    from: {
      kind: "subqueryRelation",
      query: { ...lowered.query, orderBy: [] },
      alias: rows,
    },
    orderBy: [],
  };
  const bucket = call(
    "substr",
    call("md5", ref(elements, "e")),
    constant(1n),
    constant(2n),
  );
  const outer: Select = {
    kind: "select",
    ctes: [],
    distinct: false,
    columns: [
      { kind: "alias", expr: bucket, alias: "c0" },
      {
        kind: "alias",
        expr: call(
          "string_agg",
          ref(elements, "e"),
          constant(ELEMENT_SEPARATOR),
        ),
        alias: "c1",
      },
      { kind: "alias", expr: call("count", { kind: "star" }), alias: "c2" },
      { kind: "hidden", name: "_p0", expr: call("min", ref(elements, "_p0")) },
      { kind: "hidden", name: "_p1", expr: call("max", ref(elements, "_p1")) },
      {
        kind: "hidden",
        name: "_n",
        expr: coalesce(call("sum", ref(elements, "_n")), constant(0n)),
      },
    ],
    from: { kind: "subqueryRelation", query: middle, alias: elements },
    groupBy: { kind: "exprs", exprs: [bucket] },
    orderBy: [],
    limit: { count: constant(BigInt(PACK_BUCKETS + 1)) },
  };
  const sql = printStatement(outer, env.engine);
  return {
    state,
    outer,
    compiled: {
      sql,
      ...earlyOf(outer, env.engine),
      columns: packedColumns,
      probe: false,
      limit: PACK_BUCKETS,
      personIds: [...state.personIds],
      personColumns: personColumnsOf(lowered.columns),
      physicalColumns: [...state.physical].toSorted(),
      range: statementRangeOf(state, lowered.query),
    },
    plan: {
      columns: lowered.columns.map((column, index) => ({
        label: column.label,
        printed: column.printed,
        base: bases[index] ?? "string",
        ty: column.ty,
      })),
      order: sortsOf(statement.orderBy, lowered, env),
      ...window,
    },
  };
};
