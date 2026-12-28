import type { IntervalUnit } from "../ast.ts";
import { fail } from "./context.ts";
import type { Spec } from "./spec.ts";
import { need } from "./spec.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

export const intervalOf = (count: Lowered, unit: IntervalUnit): Lowered => {
  if (
    count.sql.kind !== "constant" ||
    typeof count.sql.value !== "bigint" ||
    count.sql.value < 0n
  ) {
    return fail(
      "unsupported_syntax",
      "An interval needs a non-negative whole-number constant.",
    );
  }
  return lowered({ kind: "interval", value: count.sql, unit }, ty("interval"));
};

const spec = (unit: IntervalUnit): Spec => ({
  min: 1,
  max: 1,
  lower: (args) => intervalOf(need(args, 0), unit),
});

export const INTERVAL_SPECS: Readonly<Record<string, Spec>> = {
  toIntervalSecond: spec("second"),
  toIntervalMinute: spec("minute"),
  toIntervalHour: spec("hour"),
  toIntervalDay: spec("day"),
  toIntervalWeek: spec("week"),
  toIntervalMonth: spec("month"),
  toIntervalQuarter: spec("quarter"),
  toIntervalYear: spec("year"),
};
