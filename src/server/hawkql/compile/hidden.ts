import type { Expr } from "../ast.ts";
import type { CompileState, RelationInfo } from "./context.ts";
import { call, cast, coalesce, constant, isNull } from "./context.ts";

export const HIDDEN_NAMES = ["_p0", "_p1", "_n"] as const;

export interface HiddenRow {
  readonly p0: Expr;
  readonly p1: Expr;
  readonly count: Expr;
}

const ref = (relation: string, name: string): Expr => ({
  kind: "columnRef",
  relation,
  name,
});

const nullBigint = cast(constant(null), "BIGINT");

const sumOf = (terms: readonly Expr[]): Expr => {
  let total: Expr = constant(0n);
  for (const term of terms) {
    total = { kind: "binary", op: "+", left: total, right: term };
  }
  return total;
};

const countMatched = (project: Expr): Expr => ({
  kind: "case",
  whens: [{ condition: isNull(project), result: constant(0n) }],
  otherwise: constant(1n),
});

export const rowHidden = (
  state: CompileState,
  relations: readonly RelationInfo[],
): HiddenRow => {
  if (relations.length === 0) {
    return { p0: nullBigint, p1: nullBigint, count: constant(0n) };
  }
  const parts = relations.map((relation) => {
    if (relation.events !== undefined) {
      state.physical.add("project_id");
      const project = ref(relation.alias, "project_id");
      return {
        p0: project,
        p1: project,
        count: relation.nullFill ? countMatched(project) : constant(1n),
      };
    }
    return {
      p0: ref(relation.alias, "_p0"),
      p1: ref(relation.alias, "_p1"),
      count: ref(relation.alias, "_n"),
    };
  });
  const [only] = parts;
  if (parts.length === 1 && only !== undefined) {
    return only;
  }
  return {
    p0: call("least", ...parts.map((part) => part.p0)),
    p1: call("greatest", ...parts.map((part) => part.p1)),
    count: sumOf(parts.map((part) => coalesce(part.count, constant(0n)))),
  };
};

export const aggregateHidden = (row: HiddenRow): HiddenRow => ({
  p0: call("min", row.p0),
  p1: call("max", row.p1),
  count: coalesce(call("sum", row.count), constant(0n)),
});

export const hiddenColumns = (row: HiddenRow): Expr[] => [
  { kind: "hidden", name: "_p0", expr: row.p0 },
  { kind: "hidden", name: "_p1", expr: row.p1 },
  { kind: "hidden", name: "_n", expr: row.count },
];
