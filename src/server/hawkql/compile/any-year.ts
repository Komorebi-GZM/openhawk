import { expandedSize } from "../ast-walk.ts";
import type { Expr } from "../ast.ts";
import { call, constant } from "./context.ts";
import { fixedOffset, offsetAt } from "./timezone.ts";
import { roundToHour, shift } from "./zoned.ts";

const HOUR = 3600;
const LONG_NODES = 100;
const YEARS = Array.from({ length: 131 }, (_year, index) => 1970 + index);

const HALVES = YEARS.flatMap((year) => [
  BigInt(Date.UTC(year, 0)) * 1000n,
  BigInt(Date.UTC(year, 6)) * 1000n,
]);

export const isLong = (value: Expr): boolean =>
  expandedSize(value, LONG_NODES) > LONG_NODES;

const changeZone = (value: Expr, from: string, to: string): Expr =>
  call("change_zone", value, constant(from), constant(to));

export const clockInAnyYear = (zone: string, value: Expr): Expr => {
  const fixed = fixedOffset(zone);
  return fixed === undefined
    ? changeZone(value, "UTC", zone)
    : shift(value, fixed);
};

export const instantInAnyYear = (zone: string, clock: Expr): Expr => {
  const fixed = fixedOffset(zone);
  if (fixed !== undefined) {
    return shift(clock, -fixed);
  }
  const hourBefore = changeZone(shift(clock, -HOUR), zone, "UTC");
  return call("least", changeZone(clock, zone, "UTC"), shift(hourBefore, HOUR));
};

export const movedInAnyYear = (zone: string, clock: Expr): Expr => {
  const fixed = fixedOffset(zone);
  return fixed === undefined
    ? call(
        "least",
        shift(changeZone(shift(clock, -HOUR), zone, "UTC"), HOUR),
        shift(changeZone(shift(clock, HOUR), zone, "UTC"), -HOUR),
      )
    : shift(clock, -fixed);
};

export const startOfHourInAnyYear = (zone: string, value: Expr): Expr => {
  const minutes = new Set(
    HALVES.map((at) => ((offsetAt(zone, at) % HOUR) + HOUR) % HOUR),
  );
  const [only] = minutes;
  return minutes.size === 1 && only !== undefined
    ? roundToHour(value, only)
    : instantInAnyYear(
        zone,
        call("date_trunc", constant("hour"), clockInAnyYear(zone, value)),
      );
};
