import { Effect } from "effect";

import {
  ianaZone,
  instantOfWall,
  isUtc,
  wallAt,
} from "../hawkql/compile/timezone.ts";
import { invalidInput } from "./errors.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const daysIn = (year: number, month: number) =>
  new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

const isCalendarDay = (year: number, month: number, day: number) =>
  month >= 0 && month < 12 && day >= 1 && day <= daysIn(year, month);

const LOOSE_DAY = /^(?<year>\d{4})-(?<month>\d{1,2})-(?<day>\d{1,2})$/u;
const ISO =
  /^(?<year>\d{4})(?:-?(?<month>\d{2})(?:-?(?<day>\d{2}))?)?(?:.(?<hour>\d{2})(?::?(?<minute>\d{2})(?::?(?<second>\d{2})(?:[.,](?<fraction>\d+))?)?)?(?<zone>Z|[+-]\d{2}(?::?\d{2})?)?)?$/u;

const zoneOffset = (zone: string) => {
  if (zone === "Z") {
    return 0;
  }
  const sign = zone.startsWith("-") ? -1 : 1;
  const digits = zone.slice(1).replace(":", "");
  return (
    sign *
    (Number(digits.slice(0, 2)) * HOUR_MS +
      Number(digits.slice(2) || "0") * MINUTE_MS)
  );
};

const MAX_MS = 8.64e15 - DAY_MS;

const wallOf = (at: number, zone: string) =>
  isUtc(zone) ? at : Number(wallAt(zone, BigInt(at) * 1000n) / 1000n);

const instantOf = (wall: number, zone: string) =>
  isUtc(zone) || !(Math.abs(wall) <= MAX_MS)
    ? wall
    : Number(instantOfWall(zone, BigInt(wall) * 1000n) / 1000n);

const absoluteDate = (text: string, timezone: string): number | undefined => {
  const parts = ISO.exec(text)?.groups ?? LOOSE_DAY.exec(text)?.groups;
  if (parts === undefined) {
    return undefined;
  }
  const year = Number(parts["year"]);
  const month = Number(parts["month"] ?? "1") - 1;
  const day = Number(parts["day"] ?? "1");
  const hour = Number(parts["hour"] ?? "0");
  const minute = Number(parts["minute"] ?? "0");
  const second = Number(parts["second"] ?? "0");
  const millis = Number((parts["fraction"] ?? "").padEnd(3, "0").slice(0, 3));
  if (
    !isCalendarDay(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }
  const at = new Date(0);
  at.setUTCFullYear(year, month, day);
  at.setUTCHours(hour, minute, second, millis);
  const offset = parts["zone"];
  return offset === undefined
    ? instantOf(at.getTime(), timezone)
    : at.getTime() - zoneOffset(offset);
};

interface Shift {
  readonly unit: string;
  readonly count: number | undefined;
  readonly edge: "Start" | "End" | undefined;
}

const UNIT_LETTERS = "ydwhmsMqYDWHQ";
const DIGIT = /\d/u;

const shiftOf = (text: string): Shift | undefined => {
  let at = 0;
  while (at < text.length && !UNIT_LETTERS.includes(text.charAt(at))) {
    at += 1;
  }
  if (at === text.length) {
    return undefined;
  }
  let first = at;
  while (first > 0 && DIGIT.test(text.charAt(first - 1))) {
    first -= 1;
  }
  const rest = text.slice(at + 1);
  let edge: Shift["edge"];
  if (rest.startsWith("Start")) {
    edge = "Start";
  } else if (rest.startsWith("End")) {
    edge = "End";
  }
  return {
    unit: text.charAt(at),
    count: first === at ? undefined : Number(text.slice(first, at)),
    edge,
  };
};

interface Calendar {
  year: number;
  month: number;
  day: number;
  time: number;
}

const calendarOf = (at: number): Calendar => {
  const date = new Date(at);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth(),
    day: date.getUTCDate(),
    time: at - Math.floor(at / DAY_MS) * DAY_MS,
  };
};

const atOf = ({ year, month, day, time }: Calendar) => {
  const at = new Date(0);
  at.setUTCFullYear(year, month, Math.min(day, daysIn(year, month)));
  return at.getTime() + time;
};

const monthsBack = (calendar: Calendar, months: number): Calendar => {
  const index = calendar.year * 12 + calendar.month - months;
  return {
    ...calendar,
    year: Math.floor(index / 12),
    month: ((index % 12) + 12) % 12,
  };
};

const MONTHS = new Map([
  ["m", 1],
  ["q", 3],
  ["y", 12],
]);
const SPANS = new Map([
  ["d", DAY_MS],
  ["w", 7 * DAY_MS],
  ["h", HOUR_MS],
  ["M", MINUTE_MS],
  ["s", 1000],
]);

const END_OF_DAY = DAY_MS - 1;
const END_OF_HOUR = HOUR_MS - 1;

const shifted = (now: number, shift: Shift) => {
  const count = shift.count ?? 0;
  let start = now;
  if (shift.unit === "w") {
    const weekday = new Date(now).getUTCDay();
    if (shift.edge === "Start") {
      start -= weekday * DAY_MS;
    } else if (shift.edge === "End") {
      start += (6 - weekday) * DAY_MS;
    }
  }
  let calendar = calendarOf(start);
  const hourOf = calendar.time - (calendar.time % HOUR_MS);
  if (shift.unit === "d" && shift.edge !== undefined) {
    calendar.time = shift.edge === "Start" ? 0 : END_OF_DAY;
  } else if (shift.unit === "h" && shift.edge !== undefined) {
    calendar.time = shift.edge === "Start" ? hourOf : hourOf + END_OF_HOUR;
  } else if (shift.unit === "m" && shift.edge !== undefined) {
    calendar.day = shift.edge === "Start" ? 1 : 31;
  } else if (shift.unit === "y" && shift.edge === "Start") {
    calendar.month = 0;
    calendar.day = 1;
  } else if (shift.unit === "y" && shift.edge === "End") {
    calendar.day = 31;
  }
  calendar = monthsBack(calendar, count * (MONTHS.get(shift.unit) ?? 0));
  const back = count * (SPANS.get(shift.unit) ?? 0);
  const at = atOf(calendar) - back;
  if (shift.unit !== "q" || shift.edge === undefined) {
    return at;
  }
  const moved = calendarOf(at);
  const first = moved.month - (moved.month % 3);
  return atOf(
    shift.edge === "Start"
      ? { ...moved, month: first, day: 1 }
      : { ...moved, month: first + 2, day: 31 },
  );
};

interface Reading {
  readonly now: number;
  readonly timezone: string;
  readonly forward?: boolean;
}

interface Parsed {
  readonly at: number;
  readonly relative: "hours" | "other" | null;
}

const parse = (
  text: string,
  { now, timezone, forward = false }: Reading,
): Parsed => {
  const absolute = absoluteDate(text, timezone);
  if (absolute !== undefined) {
    return { at: absolute, relative: null };
  }
  const shift = shiftOf(text);
  if (shift === undefined) {
    return { at: now, relative: null };
  }
  const count = shift.count ?? 0;
  const wall = shifted(wallOf(now, timezone), {
    ...shift,
    count: forward ? -count : count,
  });
  return {
    at: instantOf(wall, timezone),
    relative:
      shift.unit === "h" && shift.count !== undefined ? "hours" : "other",
  };
};

const floored = (at: number, unit: number, timezone: string) =>
  instantOf(Math.floor(wallOf(at, timezone) / unit) * unit, timezone);

const checked = (name: string, at: number) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1
    ? Effect.fail(invalidInput(`${name} is out of range.`, name))
    : Effect.succeed(date.toISOString());
};

const inRange = (at: number) => Math.abs(at) <= MAX_MS;

export const timezoneOf = (name: unknown): string =>
  (typeof name === "string" ? ianaZone(name) : undefined) ?? "UTC";

export const momentOf = (name: string, text: string, reading: Reading) =>
  checked(name, parse(text, reading).at);

export const namesMoment = (text: string) =>
  absoluteDate(text, "UTC") !== undefined;

export const startOf = (name: string, text: string, reading: Reading) => {
  const { at, relative } = parse(text, reading);
  if (relative === null || !inRange(at)) {
    return checked(name, at);
  }
  const unit = relative === "hours" ? HOUR_MS : DAY_MS;
  return checked(name, floored(at, unit, reading.timezone));
};

const namesOneDay = (text: string) => text !== "" && !/^[+-]|[T :]/u.test(text);

export const dayStartOf = (name: string, text: string, reading: Reading) => {
  const { at } = parse(text, reading);
  return namesOneDay(text) && inRange(at)
    ? checked(name, floored(at, DAY_MS, reading.timezone))
    : startOf(name, text, reading);
};

export const dayEndOf = (name: string, text: string, reading: Reading) => {
  const { at } = parse(text, reading);
  if (!namesOneDay(text) || !inRange(at)) {
    return checked(name, at);
  }
  const day = Math.floor(wallOf(at, reading.timezone) / DAY_MS) * DAY_MS;
  return checked(name, instantOf(day + END_OF_DAY, reading.timezone));
};
