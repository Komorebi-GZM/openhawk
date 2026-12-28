import type { Expr } from "../ast.ts";
import type { CompileEnv } from "./context.ts";
import { call, constant } from "./context.ts";
import {
  fixedOffset,
  instantOfWall,
  MICROS,
  offsetAt,
  transitionsBetween,
  wallAt,
} from "./timezone.ts";
import {
  constantInstant,
  instant,
  NULL_FILL,
  seconds,
  shift,
  startOfDay,
  wallClock,
  windowOf,
} from "./zoned.ts";

const readsAsMidnight = (zone: string, start: bigint, latest: number) => {
  const wall = start + seconds(latest);
  const sinceMidnight = ((wall % MICROS.day) + MICROS.day) % MICROS.day;
  return wall - sinceMidnight === wallAt(zone, start);
};

export const clockOfDayStart = (
  env: CompileEnv,
  zone: string,
  dayStart: Expr,
): Expr => {
  if (
    fixedOffset(zone) !== undefined ||
    constantInstant(dayStart) !== undefined
  ) {
    return wallClock(env, zone, dayStart);
  }
  const { from, to } = windowOf(env);
  const changes = transitionsBetween(zone, from, to);
  const latest = Math.max(
    offsetAt(zone, from),
    ...changes.map(({ after }) => after),
  );
  const withoutMidnight = changes.flatMap(({ at, before, after }) => {
    const skippedFrom = at + seconds(before);
    const midnight =
      ((skippedFrom + MICROS.day - 1n) / MICROS.day) * MICROS.day;
    return midnight >= at + seconds(after)
      ? []
      : [instantOfWall(zone, midnight)];
  });
  const oldest = constantInstant(startOfDay(env, zone, instant(NULL_FILL)));
  const exceptions = [
    ...(oldest === undefined ? [] : [oldest]),
    ...withoutMidnight,
  ].filter((start) => !readsAsMidnight(zone, start, latest));
  const midnight = call("date_trunc", constant("day"), shift(dayStart, latest));
  return exceptions.length === 0
    ? midnight
    : {
        kind: "case",
        subject: dayStart,
        whens: exceptions.map((start) => ({
          condition: instant(start),
          result: instant(wallAt(zone, start)),
        })),
        otherwise: midnight,
      };
};
