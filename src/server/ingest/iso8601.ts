const DAY_MS = 24 * 60 * 60 * 1000;

const YEAR = String.raw`(\d{4}|[+-]\d{6})`;
const FRACTION = String.raw`(?:[.,](\d+))?`;
const EXTENDED_TAIL = String.raw`${FRACTION}(?:Z|([+-])(\d{2})(?::?(\d{2})|:)?)$`;
const BASIC_TAIL = String.raw`${FRACTION}(?:Z|([+-])(\d{2})(\d{2})?)$`;
const EXTENDED = new RegExp(
  String.raw`^${YEAR}-(?:(\d{2})-(\d{2})|(\d{3})|W(\d{2})-([1-7]))T(\d{2})(?::?(\d{2})(?::(\d{2}))?|(?=[.,]))${EXTENDED_TAIL}`,
  "u",
);
const BASIC = new RegExp(
  String.raw`^${YEAR}(?:(\d{2})(\d{2})|(\d{3})|W(\d{2})([1-7]))T(\d{2})(?:(\d{2})(\d{2})?)?${BASIC_TAIL}`,
  "u",
);
const MAX_YEAR = 9999;

const startOfYear = (year: number): number => {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  return date.getTime();
};

const isLeap = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const weekdayOf = (time: number): number => {
  const day = new Date(time).getUTCDay();
  return day === 0 ? 7 : day;
};

const weeksIn = (year: number): number => {
  const first = weekdayOf(startOfYear(year));
  return first === 4 || (first === 3 && isLeap(year)) ? 53 : 52;
};

const dayStart = (
  year: number,
  [month, day, ordinal, week, weekday]: readonly (number | undefined)[],
): number | undefined => {
  if (month !== undefined && day !== undefined) {
    const date = new Date(startOfYear(year));
    date.setUTCMonth(month - 1, day);
    return month >= 1 && date.getUTCMonth() === month - 1 && day >= 1
      ? date.getTime()
      : undefined;
  }
  if (ordinal !== undefined) {
    return ordinal >= 1 && ordinal <= (isLeap(year) ? 366 : 365)
      ? startOfYear(year) + (ordinal - 1) * DAY_MS
      : undefined;
  }
  if (week === undefined || weekday === undefined) {
    return undefined;
  }
  const january4 = startOfYear(year) + 3 * DAY_MS;
  const firstMonday = january4 - (weekdayOf(january4) - 1) * DAY_MS;
  return week >= 1 && week <= weeksIn(year)
    ? firstMonday + ((week - 1) * 7 + weekday - 1) * DAY_MS
    : undefined;
};

const NANOS_PER_SECOND = 1_000_000_000;

const fractionOf = (digits: string | undefined): number => {
  if (digits === undefined) {
    return 0;
  }
  let fraction = 0;
  let divisor = 1;
  for (const digit of digits) {
    divisor *= 10;
    fraction += Number(digit) / divisor;
  }
  return fraction;
};

interface Clock {
  readonly minute: number;
  readonly second: number;
  readonly nanos: number;
}

const clockOf = (
  minute: number | undefined,
  second: number | undefined,
  fraction: number,
): Clock | undefined => {
  if (minute === undefined) {
    return {
      minute: Math.trunc(fraction * 60),
      second: Math.trunc((fraction * 3600) % 60),
      nanos: Math.trunc((fraction * 3_600_000_000_000) % NANOS_PER_SECOND),
    };
  }
  if (second === undefined) {
    return {
      minute,
      second: Math.trunc(fraction * 60),
      nanos: Math.trunc((fraction * 60_000_000_000) % NANOS_PER_SECOND),
    };
  }
  const nanos = Math.round(fraction * NANOS_PER_SECOND);
  return nanos < NANOS_PER_SECOND ? { minute, second, nanos } : undefined;
};

const timeOfDay = (
  [hour = 0, minute, second]: readonly (number | undefined)[],
  digits: string | undefined,
): { readonly ms: number; readonly leap: boolean } | undefined => {
  const clock = clockOf(minute, second, fractionOf(digits));
  if (
    clock === undefined ||
    hour > 23 ||
    clock.minute > 59 ||
    clock.second > 60
  ) {
    return undefined;
  }
  const leap = clock.second === 60;
  const base = hour * 3_600_000 + clock.minute * 60_000;
  return leap
    ? { ms: base + 59_999, leap }
    : {
        ms: base + clock.second * 1000 + Math.floor(clock.nanos / 1_000_000),
        leap,
      };
};

const inYearRange = (time: number): boolean =>
  Math.abs(new Date(time).getUTCFullYear()) <= MAX_YEAR;

const isLeapSecondStandIn = (time: number): boolean => {
  const date = new Date(time);
  const nextDay = new Date(time + DAY_MS);
  return (
    date.getUTCHours() === 23 &&
    date.getUTCMinutes() === 59 &&
    date.getUTCSeconds() === 59 &&
    date.getUTCMilliseconds() === 999 &&
    nextDay.getUTCDate() === 1
  );
};

// https://github.com/time-rs/time/blob/v0.3.55/time/src/parsing/iso8601.rs#L15-L328
export const offsetDateTime = (
  value: string | undefined,
): number | undefined => {
  const match =
    value === undefined ? null : (EXTENDED.exec(value) ?? BASIC.exec(value));
  if (match === null) {
    return undefined;
  }
  const number = (index: number): number | undefined =>
    match[index] === undefined ? undefined : Number(match[index]);
  const year = Number(match[1]);
  const day =
    Math.abs(year) > MAX_YEAR
      ? undefined
      : dayStart(
          year,
          [2, 3, 4, 5, 6].map((index) => number(index)),
        );
  const time = timeOfDay(
    [7, 8, 9].map((index) => number(index)),
    match[10],
  );
  const offsetHour = number(12) ?? 0;
  const offsetMinute = number(13) ?? 0;
  if (
    day === undefined ||
    !inYearRange(day) ||
    time === undefined ||
    offsetHour > 25 ||
    offsetMinute > 59
  ) {
    return undefined;
  }
  const offsetMs = (offsetHour * 60 + offsetMinute) * 60_000;
  const instant = day + time.ms + (match[11] === "-" ? offsetMs : -offsetMs);
  return time.leap && !isLeapSecondStandIn(instant) ? undefined : instant;
};
