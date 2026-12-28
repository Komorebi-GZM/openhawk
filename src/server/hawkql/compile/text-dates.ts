import type { Expr } from "../ast.ts";
import { instantInAnyYear } from "./any-year.ts";
import { and, call, cast, coalesce, constant, or } from "./context.ts";
import { columnGuard } from "./guard.ts";
import { timeOfLooseText } from "./loose-dates.ts";
import { zonedInstant } from "./parsed-instant.ts";
import { parseWall } from "./timezone.ts";

const SEPARATOR = "[-/.]?";

const realDay = (year: string, separator = SEPARATOR): string => {
  const days = [
    `(0[1-9]|1[0-2])${separator}(0[1-9]|1[0-9]|2[0-8])`,
    `(0[13-9]|1[0-2])${separator}(29|30)`,
    `(0[13578]|1[02])${separator}31`,
  ].join("|");
  const leap = `(${year}(0[48]|[2468][048]|[13579][26])|2000)${separator}02${separator}29`;
  return `(${year}[0-9]{2}${separator}(${days})|${leap})`;
};

const ANY_DAY = realDay("[0-9]{2}");
const DAY = realDay("(1[7-9]|20)");
const EVEN_DAY = `(${realDay("[0-9]{2}", "[-/.]")}|${realDay("[0-9]{2}", "")})`;
const CLOCK = "([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?";
const OFFSET = "(Z|[+-](0[0-9]|1[0-4])(:?[0-5][0-9])?)";

const anyCase = (words: string): string =>
  words.replaceAll(/[a-z]/gu, (letter) => `[${letter.toUpperCase()}${letter}]`);

const EVEN_DATE = "^[0-9]{4}([-/.][0-9]{2}[-/.][0-9]{2}.*|[0-9]{4})$";
const EVEN_TIME =
  "^ *[0-9]{4}(-[0-9]{2}-|/[0-9]{2}/|[.][0-9]{2}[.]|[0-9]{4}([^0-9]|$))";

const DATE_TEXT = `^${ANY_DAY}([T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?)?$`;
const LOCAL_TEXT = `^ *${DAY}([T ]${CLOCK})? *$`;
const OFFSET_TEXT = `^ *${DAY}[T ]${CLOCK}${OFFSET} *$`;
const EPOCH_TEXT =
  "^([0-9]{9}|[0-9]{10}([.][0-9]{1,9})?|[0-9]{13}|[0-9]{16}|[0-9]{19})$";

const SHORT_DAY = `[0-9]{4}[-/.]([1-9][-/.][0-9]{1,2}|(0[1-9]|1[0-2])[-/.][1-9])`;
const LOOSE_CLOCK = "[0-9]{1,2}(:[0-9]{1,2}){0,2}([.][0-9]*)?";
const MARK = anyCase("(utc|gmt|msk|msd|am|pm)");
const WEEKDAY = anyCase(
  "(mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?)",
);
const MONTH = anyCase(
  "(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)",
);
const MARKS = `Z|${MARK}|${WEEKDAY}|[+-][0-9]{2}:?([0-9]{2})?`;
const LOOSE_ZONE = `([, ]*(${MARKS}))*`;
const FIRST = `^ *((Z|${MARK}|${WEEKDAY})[, ]+)*`;
const OTHER_NUMBERS = `${FIRST}(${[
  `(${SHORT_DAY}|${EVEN_DAY})([T ] *${LOOSE_CLOCK})?${LOOSE_ZONE}`,
  "(1[0-9]|2[01])[0-9]{2}([-/.](0?[1-9]|1[0-2])|0[1-9]|1[0-2])?",
  "[0-9]{9}[.][0-9]+",
  "(19|20)[0-9]{12}",
  `[0-9]{1,2}[-/.][0-9]{1,2}[-/.]([0-9]{2}|[0-9]{4})([T ] *${LOOSE_CLOCK})?${LOOSE_ZONE}`,
].join("|")}) *$`;
const OTHER_WORDS = `${FIRST}([0-9]{1,2}[- ]+${MONTH}|${MONTH}[-, ]+[0-9]{1,2})([-, T]*([0-9]{4}|${LOOSE_CLOCK}|${MARKS}))*[, ]*$`;

const matches = (text: Expr, pattern: string): Expr =>
  call("regex_match", text, constant(pattern));

const only = (condition: Expr, result: Expr): Expr => ({
  kind: "case",
  whens: [{ condition, result }],
});

const dashed = (text: Expr, rest = ""): Expr =>
  call(
    "regexp_replace",
    text,
    constant(`^(....)${SEPARATOR}(..)${SEPARATOR}(..)${rest}`),
    constant("$1-$2-$3"),
  );

export interface DateText {
  readonly sql: Expr;
  readonly property?: { readonly path: readonly string[] };
}

const unreadable = (condition: Expr, { sql, property }: DateText): Expr => {
  const name = property?.path.join(".") ?? "";
  const place =
    name === "" || /["']/u.test(name) ? "this text" : `properties.${name}`;
  return only(
    condition,
    columnGuard(
      `HawkQL reads text dates like 2026-12-15 or 2026-12-15 10:20:30, from 1700 to 2099; ${place} has a date in another form`,
      sql,
      "TIMESTAMP",
    ),
  );
};

// PostHog posthog/hogql/functions/clickhouse/conversions.py: toDate is toDateOrNull, which keeps to 1970-01-01 to 2149-06-06.
export const dateOfText = (value: DateText): Expr => {
  const text = value.sql;
  const day = call(
    "greatest",
    call("least", dashed(text, ".*$"), constant("2149-06-06")),
    constant("1970-01-01"),
  );
  return coalesce(
    cast(
      only(and(matches(text, EVEN_DATE), matches(text, DATE_TEXT)), day),
      "DATE",
    ),
    cast(unreadable(matches(text, `^${SHORT_DAY}$`), value), "DATE"),
  );
};

const epochMicros = (text: Expr): Expr => {
  const digits = call(
    "regexp_replace",
    call("replace", text, constant("."), constant("")),
    constant("^([0-9]{9})$"),
    constant("0$1"),
  );
  return call(
    "substr",
    call("concat", digits, constant("000000")),
    constant(1n),
    constant(16n),
  );
};

// PostHog posthog/hogql/functions/clickhouse/conversions.py: toDateTime is parseDateTime64BestEffortOrNull in the project's time zone.
const timeInText = (zone: string, text: Expr): Expr => {
  const clean = dashed(call("trim", text));
  const readable = (pattern: string) =>
    only(and(matches(text, EVEN_TIME), matches(text, pattern)), clean);
  return coalesce(
    instantInAnyYear(zone, cast(readable(LOCAL_TEXT), "TIMESTAMP")),
    call("time_with_offset", readable(OFFSET_TEXT)),
    call(
      "time_of_micros",
      cast(only(matches(text, EPOCH_TEXT), epochMicros(text)), "BIGINT"),
    ),
  );
};

export const timeOfAnyText = (zone: string, text: Expr): Expr =>
  coalesce(timeInText(zone, text), timeOfLooseText(zone, text, DAY));

export const isTimeText = (text: string): boolean =>
  (parseWall(text) ?? zonedInstant(text)) !== undefined;

export const timeOfText = (zone: string, value: DateText): Expr => {
  const text = value.sql;
  return coalesce(
    timeInText(zone, text),
    unreadable(
      or(matches(text, OTHER_NUMBERS), matches(text, OTHER_WORDS)),
      value,
    ),
  );
};
