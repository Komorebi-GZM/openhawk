import type { Expr, IntervalUnit } from "../ast.ts";

const DAY_MS = 86_400_000;

const UNIT_MS: Partial<Record<IntervalUnit, number>> = {
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: DAY_MS,
  week: 7 * DAY_MS,
};
const UNIT_MONTHS: Partial<Record<IntervalUnit, number>> = {
  month: 1,
  quarter: 3,
  year: 12,
};
const INTERVAL_FUNCTIONS: ReadonlyMap<string, IntervalUnit> = new Map([
  ["tointervalsecond", "second"],
  ["tointervalminute", "minute"],
  ["tointervalhour", "hour"],
  ["tointervalday", "day"],
  ["tointervalweek", "week"],
  ["tointervalmonth", "month"],
  ["tointervalquarter", "quarter"],
  ["tointervalyear", "year"],
]);
const TIME_FUNCTIONS = new Set([
  "todatetime",
  "todate",
  "todatetime64",
  "parsedatetimebesteffort",
]);
const TEXT_INTERVAL =
  /^\s*(?<count>\d+)\s+(?<unit>second|minute|hour|day|week|month|quarter|year)s?\s*$/iu;

interface Span {
  readonly count: number;
  readonly unit: IntervalUnit;
}

const wholeNumber = (expr: Expr): number | undefined => {
  if (expr.kind !== "constant") {
    return undefined;
  }
  const { value } = expr;
  let count: number | undefined;
  if (typeof value === "bigint") {
    count = Number(value);
  } else if (typeof value === "number") {
    count = value;
  }
  return count !== undefined && Number.isSafeInteger(count) ? count : undefined;
};

const UNITS: Readonly<Record<string, IntervalUnit>> = {
  second: "second",
  minute: "minute",
  hour: "hour",
  day: "day",
  week: "week",
  month: "month",
  quarter: "quarter",
  year: "year",
};

const spanOf = (expr: Expr): Span | undefined => {
  if (expr.kind === "interval") {
    const { value } = expr;
    if (value.kind === "constant" && typeof value.value === "string") {
      const match = TEXT_INTERVAL.exec(value.value)?.groups;
      return match?.["count"] === undefined
        ? undefined
        : {
            count: Number(match["count"]),
            unit: UNITS[(match["unit"] ?? "").toLowerCase()] ?? "day",
          };
    }
    const count = wholeNumber(value);
    return count === undefined ? undefined : { count, unit: expr.unit };
  }
  if (expr.kind === "call" && expr.args.length === 1) {
    const unit = INTERVAL_FUNCTIONS.get(expr.name.toLowerCase());
    const [arg] = expr.args;
    const count = arg === undefined ? undefined : wholeNumber(arg);
    return unit === undefined || count === undefined
      ? undefined
      : { count, unit };
  }
  return undefined;
};

const shifted = (ms: number, span: Span, sign: 1 | -1): number => {
  const fixed = UNIT_MS[span.unit];
  if (fixed !== undefined) {
    return ms + sign * span.count * fixed;
  }
  const date = new Date(ms);
  const total =
    date.getUTCFullYear() * 12 +
    date.getUTCMonth() +
    sign * span.count * (UNIT_MONTHS[span.unit] ?? 0);
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const end = new Date(0);
  end.setUTCFullYear(year, month + 1, 0);
  const last = end.getUTCDate();
  date.setUTCFullYear(year, month, Math.min(date.getUTCDate(), last));
  return date.getTime();
};

const parsedTime = (text: string): number | undefined => {
  const iso = /^\d{4}-\d{2}-\d{2}$/u.test(text)
    ? `${text}T00:00:00Z`
    : text.replace(" ", "T");
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/u.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(zoned);
  return Number.isNaN(ms) ? undefined : ms;
};

const nowCall = (
  expr: Extract<Expr, { kind: "call" }>,
  now: number,
): number | undefined => {
  if (expr.args.length > 0) {
    return undefined;
  }
  const name = expr.name.toLowerCase();
  if (name === "now") {
    return now;
  }
  return name === "today" ? now - (now % DAY_MS) : undefined;
};

const timeOf = (expr: Expr, now: number): number | undefined => {
  if (expr.kind === "constant") {
    return typeof expr.value === "string" ? parsedTime(expr.value) : undefined;
  }
  if (expr.kind === "call") {
    const [arg] = expr.args;
    return TIME_FUNCTIONS.has(expr.name.toLowerCase()) &&
      expr.args.length === 1 &&
      arg !== undefined
      ? timeOf(arg, now)
      : nowCall(expr, now);
  }
  if (expr.kind !== "binary" || (expr.op !== "+" && expr.op !== "-")) {
    return undefined;
  }
  const base = timeOf(expr.left, now);
  const span = spanOf(expr.right);
  return base === undefined || span === undefined
    ? undefined
    : shifted(base, span, expr.op === "+" ? 1 : -1);
};

const conjuncts = (expr: Expr | undefined): readonly Expr[] => {
  if (expr === undefined) {
    return [];
  }
  return expr.kind === "logical" && expr.op === "and"
    ? expr.exprs.flatMap(conjuncts)
    : [expr];
};

const isTimestamp = (
  expr: Expr,
  alias: string,
  only: boolean,
  column: string,
): boolean => {
  if (expr.kind !== "field") {
    return false;
  }
  const chain = expr.chain.map((part) => part.toLowerCase());
  return chain.length === 1
    ? only && chain[0] === column
    : chain.length === 2 && expr.chain[0] === alias && chain[1] === column;
};

interface Bounds {
  lower?: number;
  upper?: number;
}

const FLIPPED: Readonly<Record<string, string>> = {
  ">": "<",
  ">=": "<=",
  "<": ">",
  "<=": ">=",
};

const tighten = (bounds: Bounds, op: string, ms: number): void => {
  if (op === ">" || op === ">=") {
    bounds.lower = Math.max(bounds.lower ?? ms, ms);
  } else if (op === "<" || op === "<=") {
    bounds.upper = Math.min(bounds.upper ?? ms, ms);
  }
};

export const boundsOf = (
  where: Expr | undefined,
  alias: string,
  only: boolean,
  now: number,
  column: string,
): Bounds => {
  const bounds: Bounds = {};
  for (const term of conjuncts(where)) {
    if (
      term.kind === "between" &&
      !term.negated &&
      isTimestamp(term.expr, alias, only, column)
    ) {
      const low = timeOf(term.low, now);
      const high = timeOf(term.high, now);
      if (low !== undefined) {
        tighten(bounds, ">=", low);
      }
      if (high !== undefined) {
        tighten(bounds, "<=", high);
      }
    } else if (term.kind === "binary") {
      const left = isTimestamp(term.left, alias, only, column);
      const right = isTimestamp(term.right, alias, only, column);
      const ms = timeOf(left ? term.right : term.left, now);
      const op = left ? term.op : FLIPPED[term.op];
      if ((left || right) && ms !== undefined && op !== undefined) {
        tighten(bounds, op, ms);
      }
    }
  }
  return bounds;
};
