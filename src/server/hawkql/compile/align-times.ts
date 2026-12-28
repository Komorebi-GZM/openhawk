import type { CompareOp } from "./compare.ts";
import type { CompileEnv } from "./context.ts";
import { cast, constant, fail } from "./context.ts";
import { textConstant, toDate, toDateTime } from "./dates.ts";
import { isTimeText, timeOfAnyText } from "./text-dates.ts";
import { dayOf, instantOfWall, isUtc, parseWall, wallAt } from "./timezone.ts";
import type { Lowered } from "./types.ts";
import { inAnyYear, isNullConstant, lowered, ty } from "./types.ts";
import { constantInstant, zoneOf } from "./zoned.ts";

export const sentText = (value: Lowered): Lowered | undefined =>
  value.ty.base === "datetime" ? value.stored : undefined;

const isEmptyText = (value: Lowered): boolean => textConstant(value) === "";

export const sentBesideEmpty = (
  left: Lowered,
  right: Lowered,
): readonly [Lowered, Lowered] => [
  (isEmptyText(right) ? sentText(left) : undefined) ?? left,
  (isEmptyText(left) ? sentText(right) : undefined) ?? right,
];

export const readsAsSent = (sent: Lowered): string => {
  const name = (sent.property?.path[0] ?? "name")
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("'", String.raw`\'`);
  return `This property holds dates; to compare the text that was sent, use JSONExtractString(properties, '${name}').`;
};

const besideSent = (
  env: CompileEnv,
  sent: Lowered,
  other: Lowered,
  zone: string,
): Lowered => {
  const text = textConstant(other);
  if (text === undefined) {
    return lowered(
      timeOfAnyText(zone, other.sql),
      inAnyYear(ty("datetime", true)),
      [other],
    );
  }
  return isTimeText(text)
    ? toDateTime(env, other, zone)
    : fail(
        "invalid_date",
        `'${text}' isn't a date-time; use 'YYYY-MM-DD hh:mm:ss'. ${readsAsSent(sent)}`,
      );
};

const checkTimeText = (text: string | undefined) => {
  if (text?.trim() === "") {
    fail(
      "invalid_date",
      `'${text}' isn't a date-time; use 'YYYY-MM-DD hh:mm:ss'.`,
    );
  }
};

export const alignTimes = (
  env: CompileEnv,
  left: Lowered,
  right: Lowered,
): [Lowered, Lowered] => {
  const align = (time: Lowered, other: Lowered): Lowered => {
    if (other.ty.base !== "date" && other.ty.base !== "string") {
      return other;
    }
    const zone = zoneOf(env, time.ty);
    const sent = sentText(time);
    if (sent !== undefined && other.ty.base === "string") {
      return besideSent(env, sent, other, zone);
    }
    if (isUtc(zone)) {
      checkTimeText(textConstant(other));
      if (
        env.engine.timestampLiteral !== undefined &&
        textConstant(other) !== undefined
      ) {
        return lowered(cast(other.sql, "TIMESTAMP"), ty("datetime"));
      }
      return other;
    }
    return toDateTime(env, other, zone);
  };
  if (left.ty.base === "datetime") {
    return [left, align(left, right)];
  }
  if (right.ty.base === "datetime") {
    return [align(right, left), right];
  }
  return [left, right];
};

export const alignSent = (
  env: CompileEnv,
  left: Lowered,
  right: Lowered,
): readonly [Lowered, Lowered] =>
  sentText(left) === undefined && sentText(right) === undefined
    ? [left, right]
    : alignTimes(env, ...sentBesideEmpty(left, right));

/** IN converts a date-time to a date when a date is on its left. */
export const alignItem = (
  env: CompileEnv,
  value: Lowered,
  item: Lowered,
): Lowered => {
  if (isNullConstant(item)) {
    return item;
  }
  return value.ty.base === "date" && item.ty.base === "datetime"
    ? toDate(env, item)
    : alignTimes(env, value, item)[1];
};

const FLIPPED: Partial<Record<CompareOp, CompareOp>> = {
  "=": "=",
  "!=": "!=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

const WITHIN_DAY: Partial<Record<CompareOp, CompareOp>> = {
  "<": "<=",
  "<=": "<=",
  ">": ">",
  ">=": ">",
};

interface DayComparison {
  readonly op: CompareOp;
  readonly left: Lowered;
  readonly right: Lowered;
}

/**
 * Compares a date with a fixed date-time as two dates, since a day's start is a
 * long expression where clocks change. No date equals a time within a day, so
 * "=" and "!=" then compare the date with itself.
 */
export const compareDays = (
  env: CompileEnv,
  op: CompareOp,
  left: Lowered,
  right: Lowered,
): DayComparison | undefined => {
  if (left.ty.base === "datetime" && right.ty.base === "date") {
    const flipped = FLIPPED[op];
    return flipped === undefined
      ? undefined
      : compareDays(env, flipped, right, left);
  }
  const zone = zoneOf(env, right.ty);
  const at = constantInstant(right.sql);
  if (
    left.ty.base !== "date" ||
    right.ty.base !== "datetime" ||
    FLIPPED[op] === undefined ||
    at === undefined ||
    isUtc(zone)
  ) {
    return undefined;
  }
  const day = dayOf(wallAt(zone, at));
  const date = lowered(cast(constant(day), "DATE"), ty("date"));
  if (instantOfWall(zone, parseWall(day) ?? 0n) === at) {
    return { op, left, right: date };
  }
  const within = WITHIN_DAY[op];
  return within === undefined
    ? { op: op === "=" ? "!=" : "=", left, right: left }
    : { op: within, left, right: date };
};
