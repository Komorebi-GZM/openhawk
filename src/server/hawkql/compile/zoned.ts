import type { Expr, IntervalUnit } from "../ast.ts";
import type { CompileEnv } from "./context.ts";
import { binary, call, cast, constant, fail } from "./context.ts";
import { columnGuard } from "./guard.ts";
import {
  fixedOffset,
  ianaZone,
  instantOfWall,
  isoMicros,
  MICROS,
  offsetAt,
  parseWall,
  transitionsBetween,
  wallAt,
} from "./timezone.ts";
import type { Ty } from "./types.ts";

const HOUR = 3600;
const PAST_DAYS = 2600n;
const FUTURE_DAYS = 3n;

export const checkedZone = (name: string): string =>
  ianaZone(name) ??
  fail(
    "invalid_timezone",
    `'${name}' isn't an IANA time zone name; use one like 'America/New_York' or 'UTC'.`,
  );

export const zoneOf = (env: CompileEnv, type: Ty): string =>
  type.zone ?? env.timezone;

export const seconds = (offset: number): bigint =>
  BigInt(offset) * MICROS.second;

export const instant = (micros: bigint): Expr =>
  cast(constant(isoMicros(micros)), "TIMESTAMP");

const FIXED_UNITS: Partial<Record<IntervalUnit, bigint>> = {
  second: MICROS.second,
  minute: 60n * MICROS.second,
  hour: 3600n * MICROS.second,
  day: MICROS.day,
  week: 7n * MICROS.day,
};

const MONTHS: Partial<Record<IntervalUnit, bigint>> = {
  month: 1n,
  quarter: 3n,
  year: 12n,
};

const daysIn = (year: number, month: number): number => {
  const date = new Date(0);
  date.setUTCFullYear(year, month + 1, 0);
  return date.getUTCDate();
};

const addMonths = (micros: bigint, months: bigint): bigint => {
  const rest = ((micros % 1000n) + 1000n) % 1000n;
  const millis = (micros - rest) / 1000n;
  const date = new Date(Number(millis));
  const total =
    BigInt(date.getUTCFullYear()) * 12n + BigInt(date.getUTCMonth()) + months;
  const year = Number(total / 12n);
  const month = Number(total % 12n);
  const shifted = new Date(date.getTime());
  shifted.setUTCFullYear(
    year,
    month,
    Math.min(date.getUTCDate(), daysIn(year, month)),
  );
  return BigInt(shifted.getTime()) * 1000n + rest;
};

export const intervalMicros = (
  base: bigint,
  interval: Expr,
  sign: bigint,
): bigint | undefined => {
  if (
    interval.kind !== "interval" ||
    interval.value.kind !== "constant" ||
    typeof interval.value.value !== "bigint"
  ) {
    return undefined;
  }
  const amount = interval.value.value * sign;
  const fixed = FIXED_UNITS[interval.unit];
  if (fixed !== undefined) {
    return base + amount * fixed;
  }
  const months = MONTHS[interval.unit];
  return months === undefined ? undefined : addMonths(base, amount * months);
};

const startOfUnit = (unit: string, micros: bigint): bigint | undefined => {
  const floored = (size: bigint, shifted = 0n) =>
    micros - ((((micros + shifted) % size) + size) % size);
  switch (unit) {
    case "second":
    case "minute":
    case "hour":
    case "day": {
      return floored(FIXED_UNITS[unit] ?? MICROS.day);
    }
    case "week": {
      return floored(7n * MICROS.day, 3n * MICROS.day);
    }
    case "month":
    case "quarter":
    case "year": {
      const date = new Date(Number(floored(MICROS.day) / 1000n));
      const months = Number(MONTHS[unit] ?? 1n);
      const month = date.getUTCMonth();
      date.setUTCMonth(month - (month % months), 1);
      return BigInt(date.getTime()) * 1000n;
    }
    default: {
      return undefined;
    }
  }
};

export const constantInstant = (expr: Expr): bigint | undefined => {
  if (
    expr.kind === "cast" &&
    (expr.type === "TIMESTAMP" || expr.type === "DATE")
  ) {
    const { expr: inner } = expr;
    const value =
      inner.kind === "constant" && typeof inner.value === "string"
        ? parseWall(inner.value)
        : constantInstant(inner);
    return value === undefined || expr.type === "TIMESTAMP"
      ? value
      : value - (((value % MICROS.day) + MICROS.day) % MICROS.day);
  }
  if (expr.kind === "binary" && (expr.op === "+" || expr.op === "-")) {
    const base = constantInstant(expr.left);
    return base === undefined
      ? undefined
      : intervalMicros(base, expr.right, expr.op === "+" ? 1n : -1n);
  }
  if (expr.kind === "call" && expr.name === "date_trunc") {
    const [unit, value] = expr.args;
    const micros = value === undefined ? undefined : constantInstant(value);
    return micros !== undefined &&
      unit?.kind === "constant" &&
      typeof unit.value === "string"
      ? startOfUnit(unit.value, micros)
      : undefined;
  }
  return undefined;
};

export const shift = (expr: Expr, offset: number): Expr => {
  if (offset === 0) {
    return expr;
  }
  const amount = Math.abs(offset);
  const interval: Expr =
    amount % 60 === 0
      ? {
          kind: "interval",
          value: constant(BigInt(amount / 60)),
          unit: "minute",
        }
      : { kind: "interval", value: constant(BigInt(amount)), unit: "second" };
  return binary(offset > 0 ? "+" : "-", expr, interval);
};

export const windowOf = (env: CompileEnv): { from: bigint; to: bigint } => {
  const now = parseWall(env.now);
  if (now === undefined) {
    throw new Error(`env.now isn't an ISO instant: ${env.now}`);
  }
  const day = (now / MICROS.day) * MICROS.day;
  return {
    from: day - PAST_DAYS * MICROS.day,
    to: day + FUTURE_DAYS * MICROS.day,
  };
};

interface Step {
  readonly below: bigint;
  readonly offset: number;
}

export const NULL_FILL = 0n;

export const nullFillArm = (value: Expr, converted: bigint) => ({
  condition: binary("=", value, instant(NULL_FILL)),
  result: instant(converted),
});

interface Ladder {
  readonly value: Expr;
  readonly steps: readonly Step[];
  readonly range: { from: bigint; to: bigint };
  readonly guard: Expr;
  readonly sign: 1 | -1;
  readonly nullFill: bigint;
}

const ladder = ({
  value,
  steps,
  range,
  guard,
  sign,
  nullFill,
}: Ladder): Expr => ({
  kind: "case",
  whens: [
    nullFillArm(value, nullFill),
    { condition: binary("<", value, instant(range.from)), result: guard },
    ...steps.map((step) => ({
      condition: binary("<", value, instant(step.below)),
      result: shift(value, sign * step.offset),
    })),
    { condition: binary(">=", value, instant(range.to)), result: guard },
  ],
});

export const guardFor = (
  zone: string,
  value: Expr,
  range: { from: bigint; to: bigint },
): Expr =>
  columnGuard(
    `HawkQL converts to ${zone} only between ${isoMicros(range.from)} and ${isoMicros(range.to)}; this query reads another time`,
    value,
    "TIMESTAMP",
  );

export const wallClock = (env: CompileEnv, zone: string, value: Expr): Expr => {
  const fixed = fixedOffset(zone);
  if (fixed !== undefined) {
    return shift(value, fixed);
  }
  const folded = constantInstant(value);
  if (folded !== undefined) {
    return instant(wallAt(zone, folded));
  }
  const range = windowOf(env);
  const changes = transitionsBetween(zone, range.from, range.to);
  const last = changes.at(-1)?.after ?? offsetAt(zone, range.from);
  const steps: Step[] = [
    ...changes.map((change) => ({ below: change.at, offset: change.before })),
    { below: range.to, offset: last },
  ];
  return ladder({
    value,
    steps,
    range,
    guard: guardFor(zone, value, range),
    sign: 1,
    nullFill: wallAt(zone, NULL_FILL),
  });
};

export const instantOfClock = (
  env: CompileEnv,
  zone: string,
  wall: Expr,
): Expr => {
  const fixed = fixedOffset(zone);
  if (fixed !== undefined) {
    return shift(wall, -fixed);
  }
  const folded = constantInstant(wall);
  if (folded !== undefined) {
    return instant(instantOfWall(zone, folded));
  }
  const range = windowOf(env);
  const changes = transitionsBetween(zone, range.from, range.to);
  const first = changes[0]?.before ?? offsetAt(zone, range.from);
  const last = changes.at(-1)?.after ?? first;
  const steps: Step[] = [
    ...changes.map((change) => ({
      below: change.at + seconds(Math.max(change.before, change.after)),
      offset: change.before,
    })),
    { below: range.to + seconds(last), offset: last },
  ];
  const clocks = {
    from: range.from + seconds(first),
    to: range.to + seconds(last),
  };
  return ladder({
    value: wall,
    steps,
    range: clocks,
    guard: guardFor(zone, wall, clocks),
    sign: -1,
    nullFill: instantOfWall(zone, NULL_FILL),
  });
};

const hourStart = (env: CompileEnv, zone: string): number | undefined => {
  if (fixedOffset(zone) !== undefined) {
    return 0;
  }
  const { from, to } = windowOf(env);
  const starts = new Set(
    [
      offsetAt(zone, from),
      ...transitionsBetween(zone, from, to).map(({ after }) => after),
    ].map((offset) => ((offset % HOUR) + HOUR) % HOUR),
  );
  return starts.size === 1 ? [...starts][0] : undefined;
};

const CLOCK_STEPS: ReadonlyMap<number, string> = new Map([
  [1, "second"],
  [60, "minute"],
  [HOUR, "hour"],
]);

export const startOfStep = (step: number, value: Expr): Expr => {
  const folded = constantInstant(value);
  if (folded !== undefined) {
    const size = seconds(step);
    return instant(folded - (((folded % size) + size) % size));
  }
  const unit = CLOCK_STEPS.get(step);
  return unit === undefined
    ? call(
        "date_bin",
        { kind: "interval", value: constant(BigInt(step)), unit: "second" },
        value,
        instant(0n),
      )
    : call("date_trunc", constant(unit), value);
};

export const roundToHour = (value: Expr, start: number): Expr =>
  shift(startOfStep(HOUR, shift(value, start)), -start);

export const startOfHour = (
  env: CompileEnv,
  zone: string,
  value: Expr,
): Expr => {
  const known = constantInstant(value);
  const start =
    known === undefined
      ? hourStart(env, zone)
      : ((offsetAt(zone, known) % HOUR) + HOUR) % HOUR;
  if (start === undefined) {
    return fail(
      "unsupported_syntax",
      `HawkQL can't round times to the hour in ${zone} yet, because its clocks change by part of an hour.`,
    );
  }
  const hour = roundToHour(value, start);
  const folded = constantInstant(hour);
  return folded === undefined ? hour : instant(folded);
};

const midnight = (wall: Expr): Expr =>
  call("date_trunc", constant("day"), wall);

export const startOfDay = (
  env: CompileEnv,
  zone: string,
  value: Expr,
): Expr => {
  const fixed = fixedOffset(zone);
  if (fixed !== undefined) {
    return shift(midnight(shift(value, fixed)), -fixed);
  }
  const startAt = (micros: bigint): bigint => {
    const wall = wallAt(zone, micros);
    return instantOfWall(
      zone,
      wall - (((wall % MICROS.day) + MICROS.day) % MICROS.day),
    );
  };
  const folded = constantInstant(value);
  if (folded !== undefined) {
    return instant(startAt(folded));
  }
  const range = windowOf(env);
  const changes = transitionsBetween(zone, range.from, range.to);
  const safe = { from: range.from + MICROS.day, to: range.to };
  const guard = guardFor(zone, value, safe);
  const opening = changes[0]?.before ?? offsetAt(zone, range.from);
  const arms = [undefined, ...changes].map((change, index) => {
    const offset = change?.after ?? opening;
    const wall = midnight(shift(value, offset));
    const below = changes[index]?.at ?? range.to;
    const result: Expr =
      change === undefined
        ? shift(wall, -offset)
        : {
            kind: "case",
            whens: [
              {
                condition: binary(
                  "<",
                  wall,
                  instant(change.at + seconds(Math.max(change.before, offset))),
                ),
                result: shift(wall, -change.before),
              },
            ],
            otherwise: shift(wall, -offset),
          };
    return { condition: binary("<", value, instant(below)), result };
  });
  return {
    kind: "case",
    whens: [
      nullFillArm(value, startAt(NULL_FILL)),
      { condition: binary("<", value, instant(safe.from)), result: guard },
      ...arms,
      { condition: binary(">=", value, instant(safe.to)), result: guard },
    ],
  };
};
