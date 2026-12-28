import type { Expr } from "../ast.ts";
import { instantInAnyYear } from "./any-year.ts";
import { call, cast, coalesce, constant } from "./context.ts";

const MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const FULL_MONTH =
  "(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(UARY|RUARY|CH|IL|E|Y|UST|TEMBER|OBER|EMBER)?";
const WEEKDAY =
  "(MON(DAY)?|TUE(SDAY)?|WED(NESDAY)?|THU(RSDAY)?|FRI(DAY)?|SAT(URDAY)?|SUN(DAY)?)";

const DAY = "([0-9]{1,2})";
const YEAR = "([0-9]{4})";
const MARK = "[-/.]";
const REST = "([^0-9].*)?$";

const MONTH_FIRST = `${FULL_MONTH}[-, ]+${DAY}[-, ]+${YEAR}`;
const MONTH_SECOND = `${DAY}[- ]+${FULL_MONTH}[-, ]+${YEAR}`;
const YEAR_FIRST = `${YEAR}${MARK}${DAY}${MARK}${DAY}`;
const YEAR_LAST = `${DAY}${MARK}${DAY}${MARK}${YEAR}`;
const DAY_IS_SECOND = `${DAY}${MARK}(1[3-9]|2[0-9]|3[01])${MARK}${YEAR}`;

const SECONDS = "[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?";
const CLOCK = `(([01]?[0-9]|2[0-3]):${SECONDS}|(0?[1-9]|1[0-2]):${SECONDS} *[AP]M)`;
const ZONE = "(Z|UTC|GMT|[+-](0[0-9]|1[0-4]):?[0-5][0-9])";
const LOOSE = `^(${WEEKDAY}[, ]+)?(${MONTH_FIRST}|${MONTH_SECOND}|${YEAR_FIRST}|${YEAR_LAST})([T, ]+${CLOCK}( *${ZONE})?)?[, ]*$`;
const OFFSET_PART = `^(.*:.*?${ZONE}|.*)[, ]*$`;
const CLOCK_PARTS =
  "^[^:]*[^0-9:]([0-9]{1,2}):([0-9]{2}(:[0-9]{2}([.][0-9]+)?)?)( *([AP])M)?.*$";

const HOURS = Array.from({ length: 24 }, (_unused, hour) => hour);
const twoDigits = (value: number) => String(value).padStart(2, "0");
const HOUR_KEYS = [
  ...HOURS.map((hour) => [`${twoDigits(hour)}-`, hour] as const),
  ...HOURS.map(
    (hour) =>
      [
        `${twoDigits(hour % 12 === 0 ? 12 : hour % 12)}${hour < 12 ? "A" : "P"}`,
        hour,
      ] as const,
  ),
];

const matches = (text: Expr, pattern: string): Expr =>
  call("regex_match", text, constant(pattern));

const replaced = (text: Expr, pattern: string, replacement: string): Expr =>
  call("regexp_replace", text, constant(pattern), constant(replacement));

const only = (condition: Expr, result: Expr): Expr => ({
  kind: "case",
  whens: [{ condition, result }],
});

const lookedUp = (
  entries: readonly (readonly [key: string, number: number])[],
  key: Expr,
): Expr =>
  call(
    "substr",
    constant(entries.map(([, number]) => `${twoDigits(number)}..`).join("")),
    call("strpos", constant(entries.map(([each]) => `${each}.`).join("")), key),
    constant(2n),
  );

const dayOf = (text: Expr): Expr => {
  const named = call(
    "concat",
    replaced(text, `^.*?[^0-9]${YEAR}([T, ]+[0-9]+:.*|[, ]*)$`, "$1-0"),
    lookedUp(
      MONTHS.map((name, index) => [name, index + 1]),
      replaced(text, `^[^A-Z]*${FULL_MONTH}([^A-Z].*)?$`, "$1"),
    ),
    replaced(text, `^[^0-9]*${DAY}[^0-9].*$`, "-0$1"),
  );
  let numbers = text;
  for (const [pattern, order] of [
    [DAY_IS_SECOND, "$3-0$1-0$2"],
    [YEAR_LAST, "$3-0$2-0$1"],
    [YEAR_FIRST, "$1-0$2-0$3"],
  ] as const) {
    numbers = replaced(numbers, `^${pattern}${REST}`, order);
  }
  return replaced(
    {
      kind: "case",
      whens: [
        { condition: matches(text, "[A-Z]{3}[-, A-Z]*[0-9]"), result: named },
      ],
      otherwise: numbers,
    },
    "^([0-9]{4})-0?([0-9]{2})-0?([0-9]{2})$",
    "$1-$2-$3",
  );
};

const clockOf = (text: Expr): Expr => ({
  kind: "case",
  whens: [
    {
      condition: matches(text, ":"),
      result: call(
        "concat",
        constant(" "),
        lookedUp(
          HOUR_KEYS,
          call(
            "concat",
            call("right", replaced(text, CLOCK_PARTS, "0$1"), constant(2n)),
            call("left", replaced(text, CLOCK_PARTS, "$6-"), constant(1n)),
          ),
        ),
        replaced(text, CLOCK_PARTS, ":$2"),
      ),
    },
  ],
  otherwise: constant(""),
});

const evenText = (written: Expr): Expr => {
  const text = replaced(
    written,
    "^(MON|TUE|WED|THU|FRI|SAT|SUN)[A-Z]*[, ]+",
    "",
  );
  const offset = replaced(
    replaced(text, OFFSET_PART, "$2"),
    "^(UTC|GMT)$",
    "Z",
  );
  return call(
    "concat",
    dayOf(text),
    clockOf(text),
    replaced(offset, "^([+-][0-9]{2})([0-9]{2})$", "$1:$2"),
  );
};

const WALL = " [0-9:.]+";
const WITH_OFFSET = `${WALL}(Z|[+-][0-9:]+)`;

export const timeOfLooseText = (
  zone: string,
  source: Expr,
  realDay: string,
): Expr => {
  const written = call("upper", call("trim", source));
  const even = evenText(written);
  const readable = (rest: string) =>
    only(matches(even, `^${realDay}${rest}$`), even);
  return only(
    matches(written, LOOSE),
    coalesce(
      instantInAnyYear(zone, cast(readable(`(${WALL})?`), "TIMESTAMP")),
      call("time_with_offset", readable(WITH_OFFSET)),
    ),
  );
};
