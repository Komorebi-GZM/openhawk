// Modified from https://github.com/apache/arrow-rs/blob/58.4.1/arrow-cast/src/parse.rs
import { BASIN_REFUSED } from "./identity-build-sql.ts";

const NANOSECOND_FIRST = -9_223_372_036_854_775_808n;
const NANOSECOND_LAST = 9_223_372_036_854_775_807n;
const INT64_FIRST = -9_223_372_036_854_775_808n;
const INT64_LAST = 9_223_372_036_854_775_807n;
const MASK_BYTES = 32;
const NANO_DIGITS = 9;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const NANOS_PER_MS = 1_000_000n;
const NANOS_PER_MICRO = 1000n;
const ZONES = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);

export const refuse = (message: string): never => {
  throw new Error(`${BASIN_REFUSED}: invalid query: ${message}`);
};

const calendarDate = (year: number, month: number, day: number) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return month >= 1 &&
    month <= 12 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.getTime()
    : undefined;
};

const digitsOf = (text: string) => {
  const digits: number[] = [];
  let mask = 0n;
  for (let index = 0; index < Math.min(text.length, MASK_BYTES); index += 1) {
    const digit = (text.codePointAt(index) ?? 0) - 48;
    digits.push(digit);
    if (digit >= 0 && digit < 10) {
      mask |= 1n << BigInt(index);
    }
  }
  return { digits, mask };
};

const number = (digits: readonly number[], from: number, to: number) =>
  digits.slice(from, to).reduce((total, digit) => total * 10 + digit, 0);

const digitsAt = (mask: bigint, positions: readonly number[]) =>
  positions.every((position) => ((mask >> BigInt(position)) & 1n) === 1n);

interface Clock {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly nanos: number;
  readonly end: number;
}

const fractionAt = (text: string, digits: readonly number[], mask: bigint) => {
  let count = 0;
  while (20 + count < MASK_BYTES && digitsAt(mask, [20 + count])) {
    count += 1;
  }
  let end = 20 + count;
  while (end >= MASK_BYTES && /\d/u.test(text.charAt(end))) {
    end += 1;
  }
  const nanos = Number(
    digits
      .slice(20, 20 + Math.min(count, NANO_DIGITS))
      .join("")
      .padEnd(NANO_DIGITS, "0"),
  );
  return { count, end, nanos };
};

const clockAt = (text: string): Clock | undefined => {
  const { digits, mask } = digitsOf(text);
  const at = (index: number, char: string) => text.charAt(index) === char;
  const hour = number(digits, 11, 13);
  if (digitsAt(mask, [11, 12, 14, 15, 17, 18]) && at(13, ":") && at(16, ":")) {
    const clock = {
      hour,
      minute: number(digits, 14, 16),
      second: number(digits, 17, 19),
    };
    if (!at(19, ".")) {
      return digitsAt(mask, [19]) ? undefined : { ...clock, nanos: 0, end: 19 };
    }
    const fraction = fractionAt(text, digits, mask);
    return fraction.count === 0
      ? undefined
      : { ...clock, nanos: fraction.nanos, end: fraction.end };
  }
  if (digitsAt(mask, [11, 12, 13, 14, 15, 16]) && !digitsAt(mask, [17])) {
    return {
      hour,
      minute: number(digits, 13, 15),
      second: number(digits, 15, 17),
      nanos: 0,
      end: 17,
    };
  }
  if (
    digitsAt(mask, [11, 12, 14, 15]) &&
    at(13, ":") &&
    !digitsAt(mask, [16]) &&
    !at(16, ":")
  ) {
    return {
      hour,
      minute: number(digits, 14, 16),
      second: 0,
      nanos: 0,
      end: 16,
    };
  }
  return undefined;
};

const FIXED_OFFSET = /^(?<sign>[+-])(?<hours>\d{2})(?::?(?<minutes>\d{2}))?$/u;

const namedOffsetAt = (zone: string, utcMs: number) => {
  const parts = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(new Date(utcMs))
      .map(({ type, value }) => [type, Number(value)]),
  );
  const wall = new Date(0);
  wall.setUTCFullYear(
    parts.get("year") ?? 0,
    (parts.get("month") ?? 1) - 1,
    parts.get("day") ?? 1,
  );
  wall.setUTCHours(
    parts.get("hour") ?? 0,
    parts.get("minute") ?? 0,
    parts.get("second") ?? 0,
  );
  return Math.round(
    (wall.getTime() - (utcMs - (((utcMs % 1000) + 1000) % 1000))) / MINUTE_MS,
  );
};

const offsetMinutes = (zone: string, localMs: number) => {
  const fixed = FIXED_OFFSET.exec(zone)?.groups;
  if (fixed !== undefined) {
    const hours = Number(fixed["hours"]);
    const minutes = Number(fixed["minutes"] ?? "0");
    const total = (hours * 60 + minutes) * (fixed["sign"] === "-" ? -1 : 1);
    return hours < 24 && minutes < 60 ? total : undefined;
  }
  return ZONES.has(zone)
    ? namedOffsetAt(zone, localMs - namedOffsetAt(zone, localMs) * MINUTE_MS)
    : undefined;
};

const dateAt = (text: string) => {
  const { digits, mask } = digitsOf(text);
  return (mask & 0b11_1111_1111n) === 0b11_0110_1111n &&
    text.charAt(4) === "-" &&
    text.charAt(7) === "-"
    ? calendarDate(
        number(digits, 0, 4),
        number(digits, 5, 7),
        number(digits, 8, 10),
      )
    : undefined;
};

type Read =
  | {
      readonly kind: "read";
      readonly nanos: bigint;
      readonly localMs: number;
      readonly dateMs: number;
    }
  | { readonly kind: "refused"; readonly message: string };

const readTimestamp = (text: string): Read => {
  const failed = (context: string): Read => ({
    kind: "refused",
    message: `Error parsing timestamp from '${text}': ${context}`,
  });
  if (new TextEncoder().encode(text).length < 10) {
    return failed("timestamp must contain at least 10 characters");
  }
  const day = dateAt(text);
  if (day === undefined) {
    return failed("error parsing date");
  }
  if (text.length === 10) {
    return {
      kind: "read",
      nanos: BigInt(day) * NANOS_PER_MS,
      localMs: day,
      dateMs: day,
    };
  }
  if (!["T", "t", " "].includes(text.charAt(10))) {
    return failed("invalid timestamp separator");
  }
  const clock = clockAt(text);
  if (
    clock === undefined ||
    clock.hour > 23 ||
    clock.minute > 59 ||
    clock.second > 60
  ) {
    return failed("error parsing time");
  }
  const minuteMs = day + (clock.hour * 60 + clock.minute) * MINUTE_MS;
  const localMs = minuteMs + clock.second * 1000;
  const rest = text.slice(clock.end);
  const zoneText = rest.trimStart();
  const zone = /^[zZ]?$/u.test(rest) ? 0 : offsetMinutes(zoneText, localMs);
  if (zone === undefined) {
    return {
      kind: "refused",
      message: `Invalid timezone "${zoneText}": failed to parse timezone`,
    };
  }
  const leapFreeMs = minuteMs + Math.min(clock.second, 59) * 1000;
  return {
    kind: "read",
    nanos:
      BigInt(localMs - zone * MINUTE_MS) * NANOS_PER_MS + BigInt(clock.nanos),
    localMs,
    dateMs: Math.floor((leapFreeMs - zone * MINUTE_MS) / DAY_MS) * DAY_MS,
  };
};

const floorDiv = (value: bigint, by: bigint) =>
  value / by - (value % by !== 0n && value < 0n ? 1n : 0n);

const microsIso = (micros: bigint) => {
  const fraction = micros - floorDiv(micros, 1_000_000n) * 1_000_000n;
  return `${new Date(Number(floorDiv(micros, 1000n))).toISOString().slice(0, 19)}.${String(fraction).padStart(6, "0")}Z`;
};

export interface Bound {
  readonly floor: string;
  readonly ceil: string;
  readonly exact: boolean;
}

export const basinTimestamp = (text: string): Bound => {
  const read = readTimestamp(text);
  if (read.kind === "refused") {
    return refuse(read.message);
  }
  if (read.nanos < NANOSECOND_FIRST || read.nanos > NANOSECOND_LAST) {
    return refuse(
      `Overflow converting ${new Date(read.localMs).toISOString().slice(0, 19).replace("T", " ")} to Nanosecond. The dates that can be represented as nanoseconds have to be between 1677-09-21T00:12:44.0 and 2262-04-11T23:47:16.854775804`,
    );
  }
  const floor = floorDiv(read.nanos, NANOS_PER_MICRO);
  const exact = floor * NANOS_PER_MICRO === read.nanos;
  return {
    floor: `CAST('${microsIso(floor)}' AS TIMESTAMP)`,
    ceil: `CAST('${microsIso(exact ? floor : floor + 1n)}' AS TIMESTAMP)`,
    exact,
  };
};

const SHORT_DATES: readonly (readonly [
  bigint,
  number,
  number,
  number,
  number,
])[] = [
  [0b1_0110_1111n, 5, 7, 8, 9],
  [0b1_1010_1111n, 5, 6, 7, 9],
  [0b1010_1111n, 5, 6, 7, 8],
];

const SIGNED_DATE = /^(?<year>[+-]\d{4,})-(?<month>\d{2})-(?<day>\d{2})$/u;

const plainDate = (text: string) => {
  const { digits, mask } = digitsOf(text);
  const year = number(digits, 0, 4);
  if (text.charAt(4) !== "-") {
    return mask === 0xffn && text.length === 8
      ? calendarDate(year, number(digits, 4, 6), number(digits, 6, 8))
      : undefined;
  }
  if (mask === 0b11_0110_1111n) {
    return text.charAt(7) === "-"
      ? calendarDate(year, number(digits, 5, 7), number(digits, 8, 10))
      : undefined;
  }
  const short = SHORT_DATES.find(([shape]) => shape === mask);
  return short === undefined || text.charAt(short[2]) !== "-"
    ? undefined
    : calendarDate(
        year,
        number(digits, short[1], short[2]),
        number(digits, short[3], short[4]),
      );
};

const dateOf = (text: string) => {
  const signed = SIGNED_DATE.exec(text)?.groups;
  if (signed !== undefined) {
    return calendarDate(
      Number(signed["year"]),
      Number(signed["month"]),
      Number(signed["day"]),
    );
  }
  if (text.length > 10) {
    const read = readTimestamp(text);
    return read.kind === "read" ? read.dateMs : undefined;
  }
  return plainDate(text);
};

export const basinDate = (text: string): Bound => {
  const day = dateOf(text);
  if (day === undefined) {
    return refuse(`Cannot cast string '${text}' to value of Date32 type`);
  }
  const date = `'${new Date(day).toISOString().slice(0, 10)}'`;
  return { floor: date, ceil: date, exact: true };
};

const INTEGER = /^[+-]?\d+$/u;
const FLOAT =
  /^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|nan|inf|infinity)$/iu;

export const checkNumber = (text: string, type: string) => {
  const trimmed = text.trim();
  const fits =
    type === "BIGINT"
      ? INTEGER.test(trimmed) &&
        BigInt(trimmed) >= INT64_FIRST &&
        BigInt(trimmed) <= INT64_LAST
      : FLOAT.test(trimmed);
  if (!fits) {
    refuse(
      `Cannot cast string '${text}' to value of ${type === "BIGINT" ? "Int64" : "Float64"} type`,
    );
  }
};
