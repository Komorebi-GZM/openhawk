import { isUuid } from "../../lib/ids.ts";
import type { Call, Expr } from "../ast.ts";
import type { CompileState } from "./context.ts";
import { constant, fail } from "./context.ts";
import type { Lowered, Ty } from "./types.ts";
import { ty } from "./types.ts";

// ClickHouse's default for a UUID, which an outer join gives rows without a match.
export const NO_PERSON = "00000000-0000-0000-0000-000000000000";

export const PERSON_ID: Ty = { ...ty("string"), personId: true };

const COUNTS: ReadonlySet<string> = new Set([
  "count",
  "countdistinct",
  "countdistinctif",
  "uniq",
  "uniqexact",
  "uniqexactif",
  "uniqif",
]);
const FIRST_KEPT: ReadonlySet<string> = new Set([
  "any",
  "anyif",
  "argmax",
  "argmaxif",
  "argmin",
  "argminif",
]);
const KEPT: ReadonlySet<string> = new Set([
  "assumenotnull",
  "coalesce",
  "empty",
  "if",
  "ifnull",
  "isnotnull",
  "isnull",
  "lag",
  "laginframe",
  "lead",
  "leadinframe",
  "multiif",
  "notempty",
  "nullif",
  "tostring",
]);
const EQUALITY: ReadonlySet<string> = new Set([
  "=",
  "!=",
  "is distinct from",
  "is not distinct from",
]);

const TEXT_TYPES: ReadonlySet<string> = new Set([
  "char",
  "string",
  "text",
  "varchar",
]);
const PASSES: ReadonlySet<Expr["kind"]> = new Set<Expr["kind"]>([
  "isNull",
  "logical",
  "not",
]);

const callAllows = ({ name, args, over }: Call, child: Expr): boolean => {
  const called = name.toLowerCase();
  return (
    KEPT.has(called) ||
    ((COUNTS.has(called) || FIRST_KEPT.has(called)) && child === args[0]) ||
    over?.partitionBy.includes(child) === true ||
    over?.orderBy.some(({ expr }) => expr === child) === true
  );
};

const allows = (parent: Expr, child: Expr): boolean =>
  PASSES.has(parent.kind) ||
  (parent.kind === "binary" && EQUALITY.has(parent.op)) ||
  (parent.kind === "in" && child === parent.expr) ||
  (parent.kind === "cast" && TEXT_TYPES.has(parent.type.toLowerCase())) ||
  (parent.kind === "case" &&
    (child === parent.otherwise ||
      parent.whens.some(({ result }) => child === result))) ||
  (parent.kind === "call" && callAllows(parent, child));

export const checkPersonIdUse = (
  parent: Expr,
  child: Expr,
  value: Lowered,
): Lowered =>
  value.ty.personId !== true || allows(parent, child)
    ? value
    : fail(
        "unsupported_syntax",
        `${parent.kind === "call" ? `${parent.name}() can't take person_id` : "person_id can't be used here"}. It can be selected, counted, grouped, joined, and compared using =, != or IN.`,
      );

const keyOf = (state: CompileState, value: Lowered): Lowered => {
  const { sql } = value;
  if (value.ty.personId === true || value.ty.base === "null") {
    return value;
  }
  if (sql.kind !== "constant" || typeof sql.value !== "string") {
    return fail(
      "type_mismatch",
      "person_id can only be compared with a person's UUID or another person_id.",
    );
  }
  if (!isUuid(sql.value)) {
    return fail(
      "type_mismatch",
      `person_id is a person's UUID, and '${sql.value}' isn't one. To find a user's own ID, use distinct_id.`,
    );
  }
  const id = sql.value.toLowerCase();
  if (id === NO_PERSON) {
    return { ...value, sql: constant(""), ty: PERSON_ID };
  }
  state.personIds.add(id);
  return {
    ...value,
    sql: constant(state.env.personKeys?.get(id) ?? id),
    ty: PERSON_ID,
  };
};

export const personIdSides = (
  state: CompileState,
  left: Lowered,
  right: Lowered,
): readonly [Lowered, Lowered] =>
  left.ty.personId === true || right.ty.personId === true
    ? [keyOf(state, left), keyOf(state, right)]
    : [left, right];
