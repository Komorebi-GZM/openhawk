import { strayInterval } from "../errors.ts";
import {
  clockInAnyYear,
  instantInAnyYear,
  movedInAnyYear,
} from "./any-year.ts";
import type { CompileEnv } from "./context.ts";
import { binary, cast } from "./context.ts";
import { readTime, toDateTime } from "./dates.ts";
import { clockOf, engineConverts, moveClock } from "./move-clock.ts";
import { fixedOffset } from "./timezone.ts";
import type { Lowered } from "./types.ts";
import { inAnyYear, lowered, ty } from "./types.ts";
import { constantInstant, instant, wallClock, zoneOf } from "./zoned.ts";

const CALENDAR: ReadonlySet<string> = new Set([
  "day",
  "week",
  "month",
  "quarter",
  "year",
]);

const byCalendar = ({ sql }: Lowered): boolean =>
  sql.kind === "interval" && CALENDAR.has(sql.unit);

export const shiftTime = (
  env: CompileEnv,
  op: "+" | "-",
  value: Lowered,
  interval: Lowered,
): Lowered => {
  const nullable = value.ty.nullable || interval.ty.nullable;
  if (interval.sql.kind !== "interval") {
    throw strayInterval();
  }
  if (value.ty.base === "date" && byCalendar(interval)) {
    return lowered(
      cast(binary(op, value.sql, interval.sql), "DATE"),
      inAnyYear(ty("date", nullable), value.ty),
      [value, interval],
    );
  }
  const time = value.ty.base === "date" ? toDateTime(env, value) : value;
  const result = { ...time.ty, nullable };
  const zone = zoneOf(env, time.ty);
  if (!byCalendar(interval) || fixedOffset(zone) !== undefined) {
    return lowered(binary(op, time.sql, interval.sql), result, [
      time,
      interval,
    ]);
  }
  const wall = constantInstant(
    binary(op, wallClock(env, zone, time.sql), interval.sql),
  );
  if (wall !== undefined) {
    return lowered(instant(readTime(env, zone, wall)), result, [
      time,
      interval,
    ]);
  }
  if (time.ty.anyYear === true) {
    const clock = binary(op, clockOf(env, time, zone), interval.sql);
    return lowered(instantInAnyYear(zone, clock), result, [time, interval]);
  }
  if (engineConverts(env, zone, time.sql)) {
    const clock = binary(op, clockInAnyYear(zone, time.sql), interval.sql);
    return lowered(movedInAnyYear(zone, clock), result, [time, interval]);
  }
  const moved = moveClock(env, zone, time.sql, op, interval.sql);
  return {
    ...lowered(moved.instant, result, [time, interval]),
    clock: { zone, sql: moved.clock },
  };
};
