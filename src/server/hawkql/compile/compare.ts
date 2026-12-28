import { isUuid } from "../../lib/ids.ts";
import type { BinaryOp, Expr } from "../ast.ts";
import { and, call, coalesce, constant, fail, isNull, or } from "./context.ts";
import { textConstant } from "./dates.ts";
import { checkBoolean } from "./property-booleans.ts";
import type { Lowered, Ty } from "./types.ts";
import { isNullConstant, isNumeric, isTime } from "./types.ts";

export type CompareOp = Extract<
  BinaryOp,
  | "="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "like"
  | "not like"
  | "ilike"
  | "not ilike"
  | "=~"
  | "!~"
  | "=~*"
  | "!~*"
>;

const POSITIVE: ReadonlySet<CompareOp> = new Set([
  "=",
  "like",
  "ilike",
  "=~",
  "=~*",
]);
const NEGATIVE: ReadonlySet<CompareOp> = new Set([
  "!=",
  "not like",
  "not ilike",
  "!~",
  "!~*",
]);

const nullable = (value: Lowered): boolean =>
  value.ty.nullable && value.cteProperty !== true;

const regexLike = (left: Expr, right: Expr, insensitive: boolean): Expr =>
  call("regex_match", left, right, constant(insensitive ? "is" : "s"));

export const bareCompare = (op: CompareOp, left: Expr, right: Expr): Expr => {
  if (op === "=~" || op === "=~*") {
    return regexLike(left, right, op === "=~*");
  }
  if (op === "!~" || op === "!~*") {
    return { kind: "not", expr: regexLike(left, right, op === "!~*") };
  }
  return { kind: "binary", op, left, right };
};

// The engines order NaN before or after every number; ClickHouse finds it neither smaller nor larger.
export const besideNaN = (
  ordered: Expr,
  ...sides: readonly Lowered[]
): Expr => {
  const guards = sides
    .filter((side) => side.ty.maybeNaN === true)
    .map((side): Expr => ({ kind: "not", expr: call("isnan", side.sql) }));
  return guards.length === 0 ? ordered : and(ordered, ...guards);
};

export interface Sortable {
  readonly sql: Expr;
  readonly ty: Pick<Ty, "maybeNaN">;
}

export const withoutNaN = (value: Sortable): Expr =>
  value.ty.maybeNaN === true
    ? {
        kind: "case",
        whens: [
          {
            condition: { kind: "not", expr: call("isnan", value.sql) },
            result: value.sql,
          },
        ],
      }
    : value.sql;

export const nullForNaN = (value: Lowered): Lowered =>
  value.ty.maybeNaN === true
    ? { ...value, sql: withoutNaN(value), ty: { ...value.ty, nullable: true } }
    : value;

const isEquality = (op: CompareOp): boolean =>
  POSITIVE.has(op) || NEGATIVE.has(op);

export const compareValues = (
  op: CompareOp,
  left: Lowered,
  right: Lowered,
): Expr => {
  const bare = bareCompare(op, left.sql, right.sql);
  return isEquality(op) ? bare : besideNaN(bare, left, right);
};

export const compare = (op: CompareOp, left: Lowered, right: Lowered): Expr => {
  const bare = compareValues(op, left, right);
  const leftNull = isNullConstant(left);
  const rightNull = isNullConstant(right);
  if (isEquality(op)) {
    const negated = NEGATIVE.has(op);
    if (rightNull) {
      return isNull(left.sql, negated);
    }
    if (leftNull) {
      return isNull(right.sql, negated);
    }
  } else if (leftNull || rightNull) {
    return constant(false);
  }
  if (!nullable(left) && !nullable(right)) {
    return bare;
  }
  const withConstant =
    left.sql.kind === "constant" || right.sql.kind === "constant";
  if (POSITIVE.has(op)) {
    if (withConstant) {
      return coalesce(bare, constant(false));
    }
    return op === "="
      ? {
          kind: "binary",
          op: "is not distinct from",
          left: left.sql,
          right: right.sql,
        }
      : coalesce(bare, and(isNull(left.sql), isNull(right.sql)));
  }
  if (NEGATIVE.has(op)) {
    if (withConstant) {
      return coalesce(bare, constant(true));
    }
    return op === "!="
      ? {
          kind: "binary",
          op: "is distinct from",
          left: left.sql,
          right: right.sql,
        }
      : coalesce(bare, or(isNull(left.sql, true), isNull(right.sql, true)));
  }
  return coalesce(bare, constant(false));
};

const comparable = (left: Ty, right: Ty): boolean =>
  !(
    (left.base === "string" && isNumeric(right)) ||
    (right.base === "string" && isNumeric(left))
  );

const TIME_OF_DAY = /\d[Tt\s]/u;

const checkDay = (value: Lowered, other: Lowered) => {
  const text = value.ty.base === "date" ? textConstant(other) : undefined;
  if (text?.trim() === "") {
    fail("invalid_date", `'${text}' isn't a date; use 'YYYY-MM-DD'.`);
  }
  if (text !== undefined && TIME_OF_DAY.test(text)) {
    fail(
      "type_mismatch",
      `Can't compare a date with '${text}', which has a time; use 'YYYY-MM-DD', or wrap the text in toDateTime().`,
    );
  }
};

const sameUuid = (value: Lowered, other: Lowered): Lowered => {
  const text = value.ty.eventUuid === true ? textConstant(other) : undefined;
  if (text !== undefined && !isUuid(text)) {
    fail("type_mismatch", `uuid is an event's UUID, and '${text}' isn't one.`);
  }
  return text === undefined
    ? other
    : { ...other, sql: constant(text.toLowerCase()) };
};

export const sameUuids = (
  left: Lowered,
  right: Lowered,
): readonly [Lowered, Lowered] => [
  sameUuid(right, left),
  sameUuid(left, right),
];

export const checkComparable = (left: Lowered, right: Lowered) => {
  checkDay(left, right);
  checkDay(right, left);
  checkBoolean(left, right);
  if (
    (isTime(left.ty) && isNumeric(right.ty)) ||
    (isNumeric(left.ty) && isTime(right.ty))
  ) {
    fail(
      "type_mismatch",
      "Can't compare a date with a number; wrap the number in fromUnixTimestamp().",
    );
  }
  if (!comparable(left.ty, right.ty)) {
    fail(
      "type_mismatch",
      "Can't compare text with a number; wrap the text in toFloat() or toInt().",
    );
  }
};

export const checkFloat = (left: Lowered, right: Lowered) => {
  if (left.ty.base === "float" || right.ty.base === "float") {
    checkComparable(left, right);
  }
};
