import type { Expr } from "../ast.ts";
import { clockInAnyYear, isLong } from "./any-year.ts";
import type { CompileEnv } from "./context.ts";
import { and, binary, fail } from "./context.ts";
import { clockOfDayStart } from "./day-clock.ts";
import {
  instantOfWall,
  MICROS,
  offsetAt,
  transitionsBetween,
  wallAt,
} from "./timezone.ts";
import type { Lowered } from "./types.ts";
import {
  guardFor,
  instant,
  intervalMicros,
  NULL_FILL,
  nullFillArm,
  seconds,
  shift,
  wallClock,
  windowOf,
  zoneOf,
} from "./zoned.ts";

const HOUR = 3600;
const YEAR = 366n * MICROS.day;
const REACH = 20n * YEAR;
const OLDER_RULES: ReadonlySet<string> = new Set([
  "Africa/Casablanca",
  "Africa/El_Aaiun",
  "America/Edmonton",
  "America/Inuvik",
  "America/Rainy_River",
  "America/Vancouver",
  "America/Winnipeg",
  "America/Yellowknife",
  "Canada/Central",
  "Canada/Mountain",
  "Canada/Pacific",
  "Europe/Chisinau",
  "Europe/Tiraspol",
]);

const CLAMPED: ReadonlySet<string> = new Set(["month", "quarter", "year"]);

interface Moved {
  readonly instant: Expr;
  readonly clock: Expr;
}

export const engineConverts = (
  env: CompileEnv,
  zone: string,
  value: Expr,
): boolean => {
  if (!isLong(value) || OLDER_RULES.has(zone)) {
    return false;
  }
  const { from, to } = windowOf(env);
  return transitionsBetween(zone, from - REACH, to).every(
    ({ before, after }) => Math.abs(after - before) === HOUR,
  );
};

export const clockOf = (
  env: CompileEnv,
  value: Lowered,
  zone = zoneOf(env, value.ty),
): Expr => {
  if (value.ty.anyYear === true) {
    return clockInAnyYear(zone, value.sql);
  }
  if (value.startsDayIn === zone) {
    return clockOfDayStart(env, zone, value.sql);
  }
  if (value.clock?.zone === zone) {
    return value.clock.sql;
  }
  return engineConverts(env, zone, value.sql)
    ? clockInAnyYear(zone, value.sql)
    : wallClock(env, zone, value.sql);
};

const choose = (
  whens: Extract<Expr, { kind: "case" }>["whens"],
  otherwise: Expr,
): Expr =>
  whens.length === 0 ? otherwise : { kind: "case", whens, otherwise };

const mover = (zone: string, op: "+" | "-", interval: Expr) => {
  const sign = op === "+" ? 1n : -1n;
  const tooFar = () =>
    fail(
      "unsupported_syntax",
      `HawkQL adds at most 20 years to a date-time column in ${zone}.`,
    );
  if (
    interval.kind !== "interval" ||
    interval.value.kind !== "constant" ||
    typeof interval.value.value !== "bigint" ||
    interval.value.value > REACH / MICROS.day
  ) {
    return tooFar();
  }
  return (wall: bigint): bigint => {
    const moved = intervalMicros(wall, interval, sign) ?? tooFar();
    const distance = moved > wall ? moved - wall : wall - moved;
    return distance > REACH ? tooFar() : moved;
  };
};

export const moveClock = (
  env: CompileEnv,
  zone: string,
  value: Expr,
  op: "+" | "-",
  interval: Expr,
): Moved => {
  const range = windowOf(env);
  const move = mover(zone, op, interval);
  const slack =
    interval.kind === "interval" && CLAMPED.has(interval.unit)
      ? 3n * MICROS.day
      : 0n;
  const changes = transitionsBetween(zone, range.from, range.to);
  const reached = {
    from: (move(range.from) / YEAR - 1n) * YEAR,
    to: (move(range.to) / YEAR + 2n) * YEAR,
  };
  const targets = transitionsBetween(zone, reached.from, reached.to);
  const arms = [undefined, ...changes].map((change, index) => {
    const offset = change?.after ?? offsetAt(zone, range.from);
    const until = changes[index]?.at ?? range.to;
    const from = move((change?.at ?? range.from) + seconds(offset)) - slack;
    const to = move(until + seconds(offset)) + slack;
    const clock = binary(op, shift(value, offset), interval);
    const switchOf = ({ at, before }: (typeof targets)[number]) =>
      at + seconds(before);
    const settled =
      targets.findLast((target) => switchOf(target) <= from)?.after ??
      offsetAt(zone, reached.from);
    const crossed = targets.filter(
      (target) => switchOf(target) > from && switchOf(target) < to,
    );
    const skipped = targets.filter(
      (target) =>
        target.after > target.before &&
        switchOf(target) < to &&
        target.at + seconds(target.after) > from,
    );
    return {
      below: binary("<", value, instant(until)),
      instant: choose(
        crossed.map((target) => ({
          condition: binary("<", clock, instant(switchOf(target))),
          result: shift(clock, -target.before),
        })),
        shift(clock, -(crossed.at(-1)?.after ?? settled)),
      ),
      clock: choose(
        skipped.map((target) => ({
          condition: and(
            binary(">=", clock, instant(switchOf(target))),
            binary("<", clock, instant(target.at + seconds(target.after))),
          ),
          result: shift(clock, target.before - target.after),
        })),
        clock,
      ),
    };
  });
  const guard = guardFor(zone, value, range);
  const filled = move(wallAt(zone, NULL_FILL));
  const pick = (part: "instant" | "clock", nullFill: bigint): Expr => ({
    kind: "case",
    whens: [
      nullFillArm(value, nullFill),
      { condition: binary("<", value, instant(range.from)), result: guard },
      ...arms.map((arm) => ({ condition: arm.below, result: arm[part] })),
      { condition: binary(">=", value, instant(range.to)), result: guard },
    ],
  });
  return {
    instant: pick("instant", instantOfWall(zone, filled)),
    clock: pick("clock", filled),
  };
};
