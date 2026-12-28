import { TIMEZONES } from "../../api/project-choices.ts";

const MICROS_PER_SECOND = 1_000_000n;
const MICROS_PER_DAY = 86_400n * MICROS_PER_SECOND;
const ZONE_NAMES: ReadonlySet<string> = new Set(TIMEZONES);

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatter = (zone: string): Intl.DateTimeFormat | undefined => {
  const known = formatters.get(zone);
  if (known !== undefined) {
    return known;
  }
  try {
    const created = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      era: "short",
    });
    formatters.set(zone, created);
    return created;
  } catch {
    return undefined;
  }
};

export const ianaZone = (name: string): string | undefined =>
  ZONE_NAMES.has(name) ? name : undefined;

export const isUtc = (zone: string): boolean =>
  formatter(zone)?.resolvedOptions().timeZone === "UTC";

const FIXED_OFFSET = /^Etc\/GMT(?<sign>[+-])(?<hours>\d{1,2})$/u;

export const fixedOffset = (zone: string): number | undefined => {
  if (isUtc(zone)) {
    return 0;
  }
  const match = FIXED_OFFSET.exec(zone);
  const sign = match?.groups?.["sign"];
  const hours = match?.groups?.["hours"];
  if (sign === undefined || hours === undefined) {
    return undefined;
  }
  return (sign === "+" ? -1 : 1) * Number(hours) * 3600;
};

const floorDiv = (value: bigint, divisor: bigint): bigint => {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
};

const utcMillis = (fields: readonly number[]): number => {
  const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] =
    fields;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
};

export const offsetAt = (zone: string, micros: bigint): number => {
  const format = formatter(zone);
  if (format === undefined) {
    throw new Error(`unvalidated time zone ${zone}`);
  }
  const seconds = floorDiv(micros, MICROS_PER_SECOND);
  const parts = format.formatToParts(new Date(Number(seconds) * 1000));
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((item) => item.type === type)?.value ?? Number.NaN);
  const bce = parts.find((item) => item.type === "era")?.value === "BC";
  const year = bce ? 1 - part("year") : part("year");
  const local = utcMillis([
    year,
    part("month"),
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  ]);
  return Math.round(local / 1000 - Number(seconds));
};

export interface Transition {
  readonly at: bigint;
  readonly before: number;
  readonly after: number;
}

const firstWith = (
  zone: string,
  low: bigint,
  high: bigint,
  after: number,
): bigint => {
  let lo = low;
  let hi = high;
  while (hi - lo > MICROS_PER_SECOND) {
    const mid = floorDiv((lo + hi) / 2n, MICROS_PER_SECOND) * MICROS_PER_SECOND;
    if (offsetAt(zone, mid) === after) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
};

const transitionCache = new Map<string, readonly Transition[]>();

export const transitionsBetween = (
  zone: string,
  from: bigint,
  to: bigint,
): readonly Transition[] => {
  const key = `${zone} ${from} ${to}`;
  const known = transitionCache.get(key);
  if (known !== undefined) {
    return known;
  }
  const found: Transition[] = [];
  let previous = offsetAt(zone, from);
  for (let day = from; day < to; day += MICROS_PER_DAY) {
    const next = day + MICROS_PER_DAY < to ? day + MICROS_PER_DAY : to;
    const offset = offsetAt(zone, next);
    if (offset !== previous) {
      const at = firstWith(zone, day, next, offset);
      if (at < to) {
        found.push({ at, before: previous, after: offset });
      }
      previous = offset;
    }
  }
  transitionCache.set(key, found);
  return found;
};

export const wallAt = (zone: string, micros: bigint): bigint =>
  micros + BigInt(offsetAt(zone, micros)) * MICROS_PER_SECOND;

const firstInstant = (
  zone: string,
  wall: bigint,
  skipped: "before" | "after",
): bigint => {
  const offsets = {
    before: offsetAt(zone, wall - MICROS_PER_DAY),
    after: offsetAt(zone, wall + MICROS_PER_DAY),
  };
  const candidates = [...new Set([offsets.before, offsets.after])]
    .map((offset) => wall - BigInt(offset) * MICROS_PER_SECOND)
    .filter((instant) => wallAt(zone, instant) === wall)
    .toSorted((left, right) => Number(left - right));
  return candidates[0] ?? wall - BigInt(offsets[skipped]) * MICROS_PER_SECOND;
};

export const instantOfWall = (zone: string, wall: bigint): bigint =>
  firstInstant(zone, wall, "before");

/** Reads a time as ClickHouse does: one the clocks skip takes the offset after the change. */
export const instantOfTime = (zone: string, wall: bigint): bigint =>
  firstInstant(zone, wall, "after");

const ISO_PARTS =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})(?:[ T](?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.(?<fraction>\d{1,6}))?)?Z?$/u;

export const parseWall = (text: string): bigint | undefined => {
  const groups = ISO_PARTS.exec(text)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const field = (name: string) => Number(groups[name] ?? "0");
  const millis = utcMillis([
    field("year"),
    field("month"),
    field("day"),
    field("hour"),
    field("minute"),
    field("second"),
  ]);
  const date = new Date(millis);
  if (
    date.getUTCMonth() + 1 !== field("month") ||
    date.getUTCDate() !== field("day") ||
    field("hour") > 23 ||
    field("minute") > 59 ||
    field("second") > 59
  ) {
    return undefined;
  }
  const fraction = BigInt((groups["fraction"] ?? "").padEnd(6, "0"));
  return BigInt(millis) * 1000n + fraction;
};

export const isoMicros = (micros: bigint): string => {
  const millis = floorDiv(micros, 1000n);
  const rest = (micros - millis * 1000n).toString().padStart(3, "0");
  const text = new Date(Number(millis)).toISOString();
  return `${text.slice(0, -1)}${rest}Z`;
};

const INSTANT = /^(?<seconds>.{19})(?<fraction>\.\d+)?Z$/u;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const offsetText = (offset: number): string => {
  const size = Math.abs(offset);
  const parts = [Math.floor(size / 3600), Math.floor(size / 60) % 60];
  if (size % 60 !== 0) {
    parts.push(size % 60);
  }
  return `${offset < 0 ? "-" : "+"}${parts.map((part) => twoDigits(part)).join(":")}`;
};

/** An instant such as 2026-12-15T11:00:00Z as the zone's clock and offset. UTC keeps its text. */
export const localTime = (zone: string, instant: string): string => {
  const parts = INSTANT.exec(instant)?.groups;
  const at = Date.parse(`${parts?.["seconds"]}Z`);
  if (isUtc(zone) || parts === undefined || Number.isNaN(at)) {
    return instant;
  }
  const offset = offsetAt(zone, BigInt(at) * 1000n);
  const clock = new Date(at + offset * 1000).toISOString();
  return `${clock.slice(0, clock.indexOf("."))}${parts["fraction"] ?? ""}${offsetText(offset)}`;
};

export const dayOf = (wall: bigint): string => isoMicros(wall).slice(0, 10);

export const MICROS = {
  second: MICROS_PER_SECOND,
  day: MICROS_PER_DAY,
} as const;
