import type { Expr } from "../ast.ts";
import type { CompileEnv } from "./context.ts";
import { binary, cast, constant, fail } from "./context.ts";
import {
  datePart,
  isTime,
  wallOf,
  wholeUnits,
  wordOf,
} from "./date-functions.ts";
import { toDateTime } from "./dates.ts";
import type { Spec } from "./spec.ts";
import { anyNullable, need, zoneArg } from "./spec.ts";
import { offsetAt } from "./timezone.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";
import { zoneOf } from "./zoned.ts";

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;

const plus = (value: Expr, amount: number): Expr =>
  amount === 0 ? value : binary("+", value, constant(amount));

const DIFF_UNITS = {
  second: ["second", "seconds", "ss", "s"],
  minute: ["minute", "minutes", "mi", "n"],
  hour: ["hour", "hours", "hh", "h"],
  day: ["day", "days", "dd", "d"],
  week: ["week", "weeks", "wk", "ww"],
  month: ["month", "months", "mm", "m"],
  quarter: ["quarter", "quarters", "qq", "q"],
  year: ["year", "years", "yyyy", "yy"],
} as const;

const DIFF_UNIT_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries(DIFF_UNITS).flatMap(([unit, names]) =>
    names.map((name) => [name, unit] as const),
  ),
);

type Count = (value: Lowered) => Expr;

const counter = (env: CompileEnv, unit: string, zone: string): Count => {
  const instant = (value: Lowered): Expr =>
    datePart(
      "epoch",
      value.ty.base === "datetime"
        ? value.sql
        : toDateTime(env, value, zone).sql,
    );
  const wall = (value: Lowered): Expr => wallOf(env, value, zone);
  const inYear =
    (name: "month" | "quarter", size: number): Count =>
    (value) =>
      binary(
        "+",
        binary("*", datePart("year", wall(value)), constant(size)),
        datePart(name, wall(value)),
      );
  switch (unit) {
    case "second": {
      return (value) => wholeUnits(instant(value), 1);
    }
    case "minute": {
      return (value) => wholeUnits(instant(value), MINUTE);
    }
    case "hour": {
      const start = -(offsetAt(zone, 0n) % HOUR);
      return (value) => wholeUnits(plus(instant(value), start), HOUR);
    }
    case "day": {
      return (value) => wholeUnits(datePart("epoch", wall(value)), DAY);
    }
    case "week": {
      return (value) =>
        wholeUnits(plus(datePart("epoch", wall(value)), 3 * DAY), 7 * DAY);
    }
    case "month": {
      return inYear("month", 12);
    }
    case "quarter": {
      return inYear("quarter", 4);
    }
    case "year": {
      return (value) => datePart("year", wall(value));
    }
    default: {
      return fail(
        "unsupported_syntax",
        "dateDiff() counts second, minute, hour, day, week, month, quarter or year.",
      );
    }
  }
};

const CLOCK_DIFFS: ReadonlySet<string> = new Set(["second", "minute", "hour"]);

const sharedZone = (
  env: CompileEnv,
  unit: string,
  times: readonly Lowered[],
): string => {
  const [zone = "UTC", ...others] = new Set(
    times
      .filter((time) => time.ty.base === "datetime")
      .map((time) => zoneOf(env, time.ty)),
  );
  if (
    CLOCK_DIFFS.has(unit) &&
    zone !== "UTC" &&
    times.some((time) => time.ty.base === "date")
  ) {
    return fail(
      "unsupported_syntax",
      `dateDiff() can't count ${unit}s between a date and a time in ${zone}; name the date's time zone as its last argument.`,
    );
  }
  return others.length === 0
    ? zone
    : fail(
        "unsupported_syntax",
        `dateDiff() got times in ${zone} and ${others.join(", ")}; name one time zone as its last argument.`,
      );
};

const dateDiff: Spec = {
  min: 3,
  max: 4,
  lower: (args, { state: { env } }) => {
    const unit = DIFF_UNIT_NAMES.get(wordOf("dateDiff", "unit", need(args, 0)));
    const times = [need(args, 1), need(args, 2)] as const;
    if (!times.every((time) => isTime(time))) {
      return fail(
        "type_mismatch",
        "dateDiff() takes dates or date-times; wrap text in toDateTime().",
      );
    }
    const count = counter(
      env,
      unit ?? "",
      zoneArg(args, 3) ?? sharedZone(env, unit ?? "", times),
    );
    const type = ty("integer", anyNullable(times));
    return times.some((time) => time.ty.base === "null")
      ? lowered(cast(constant(null), "BIGINT"), type, times)
      : lowered(
          cast(binary("-", count(times[1]), count(times[0])), "BIGINT"),
          type,
          times,
        );
  },
};

export const DATE_DIFF_SPECS: Readonly<Record<string, Spec>> = { dateDiff };
