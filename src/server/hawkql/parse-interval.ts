import type { Expr, IntervalUnit } from "./ast.ts";
import type { Cursor } from "./cursor.ts";
import { HawkQLError } from "./errors.ts";
import type { Token } from "./lexer.ts";

type ParseExpr = (cursor: Cursor) => Expr;

export const UNITS: ReadonlyMap<string, IntervalUnit> = new Map([
  ["SECOND", "second"],
  ["MINUTE", "minute"],
  ["HOUR", "hour"],
  ["DAY", "day"],
  ["WEEK", "week"],
  ["MONTH", "month"],
  ["QUARTER", "quarter"],
  ["YEAR", "year"],
  ["YYYY", "year"],
]);

const TEXT_UNITS: ReadonlyMap<string, IntervalUnit> = new Map(
  [...UNITS.entries()]
    .filter(([word]) => word !== "YYYY")
    .flatMap(([word, unit]): [string, IntervalUnit][] => [
      [word.toLowerCase(), unit],
      [`${word.toLowerCase()}s`, unit],
    ]),
);

const MAX_COUNT = 9_223_372_036_854_775_807n;
const MAX_FAILED_TRIES = 256;

const failedAt = new WeakMap<Cursor, Set<string>>();
const reserving = new WeakMap<Cursor, number>();
const entered = new WeakMap<Cursor, number>();
const inTextTry = new WeakSet<Cursor>();
const unitAt = new WeakMap<Cursor, readonly boolean[]>();

const isUnit = (token: Token): boolean =>
  token.kind === "word" && UNITS.has(token.upper);

const unitAhead = (cursor: Cursor): boolean => {
  const { index } = cursor.mark();
  let ahead = unitAt.get(cursor);
  if (ahead === undefined) {
    const tokens: Token[] = [];
    for (let at = -index; tokens.at(-1)?.kind !== "eof"; at += 1) {
      tokens.push(cursor.peek(at));
    }
    const found: boolean[] = Array.from({ length: tokens.length }, () => false);
    for (let at = tokens.length - 2; at >= 0; at -= 1) {
      const token = tokens[at];
      const before = tokens[at - 1];
      found[at] =
        (found[at + 1] ?? false) ||
        (token !== undefined &&
          isUnit(token) &&
          !(before?.kind === "op" && before.text === "."));
    }
    ahead = found;
    unitAt.set(cursor, ahead);
  }
  return ahead[index] ?? false;
};

const attempt = (cursor: Cursor, parse: () => Expr): Expr | undefined => {
  const mark = cursor.mark();
  const failed = failedAt.get(cursor) ?? new Set<string>();
  failedAt.set(cursor, failed);
  const key = `${mark.index}:${(reserving.get(cursor) ?? 0) > 0}:${inTextTry.has(cursor)}`;
  if (failed.has(key)) {
    return undefined;
  }
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof HawkQLError) || error.code !== "syntax_error") {
      throw error;
    }
    cursor.reset(mark);
    failed.add(key);
    if (failed.size > MAX_FAILED_TRIES) {
      return cursor.fail(
        "too_complex",
        "The INTERVALs here are too ambiguous to read; add parentheses.",
      );
    }
    return undefined;
  }
};

const withUnit = (cursor: Cursor, parseExpr: ParseExpr): Expr => {
  const value = parseExpr(cursor);
  const unit = UNITS.get(cursor.peek().upper);
  if (cursor.peek().kind !== "word" || unit === undefined) {
    return cursor.fail(
      "syntax_error",
      "Expected an interval unit such as DAY.",
    );
  }
  cursor.next();
  return { kind: "interval", value, unit };
};

const fromText = (cursor: Cursor): Expr => {
  const token = cursor.next();
  const space = token.text.indexOf(" ");
  if (space === -1) {
    return cursor.fail(
      "bad_interval",
      "Unsupported interval type: must be in the format '<count> <unit>'",
      token,
    );
  }
  const count = token.text.slice(0, space);
  const unitText = token.text.slice(space + 1);
  if (!/^[0-9]+$/u.test(count)) {
    return cursor.fail(
      "bad_interval",
      `Unsupported interval count: '${count}' is not a valid integer`,
      token,
    );
  }
  if (BigInt(count) > MAX_COUNT) {
    return cursor.fail(
      "bad_interval",
      `Unsupported interval count: '${count}' is too large`,
      token,
    );
  }
  const unit = TEXT_UNITS.get(unitText);
  if (unit === undefined) {
    return cursor.fail(
      "bad_interval",
      `Unsupported interval unit: ${unitText}`,
      token,
    );
  }
  return {
    kind: "interval",
    value: { kind: "constant", value: BigInt(count) },
    unit,
  };
};

const reserved = (cursor: Cursor, parse: () => Expr): Expr | undefined => {
  reserving.set(cursor, (reserving.get(cursor) ?? 0) + 1);
  try {
    return attempt(cursor, parse);
  } finally {
    reserving.set(cursor, (reserving.get(cursor) ?? 1) - 1);
  }
};

const textValue = (cursor: Cursor, parseExpr: ParseExpr): Expr => {
  if ((reserving.get(cursor) ?? 0) > 0) {
    return fromText(cursor);
  }
  if (isUnit(cursor.peek(1))) {
    return withUnit(cursor, parseExpr);
  }
  const string = cursor.mark();
  cursor.next();
  const ahead = unitAhead(cursor) && !inTextTry.has(cursor);
  cursor.reset(string);
  if (!ahead) {
    return fromText(cursor);
  }
  inTextTry.add(cursor);
  try {
    return (
      attempt(cursor, () => withUnit(cursor, parseExpr)) ?? fromText(cursor)
    );
  } finally {
    inTextTry.delete(cursor);
  }
};

// HogQLParser.g4 `INTERVAL columnExpr interval | INTERVAL STRING_LITERAL`
export const interval = (
  cursor: Cursor,
  parseExpr: ParseExpr,
): Expr | undefined => {
  const start = cursor.mark();
  const before = entered.get(cursor) ?? 0;
  entered.set(cursor, before + 1);
  cursor.next();
  if (cursor.peek().kind === "string") {
    return textValue(cursor, parseExpr);
  }
  if ((reserving.get(cursor) ?? 0) > 0 || !unitAhead(cursor)) {
    cursor.reset(start);
    return undefined;
  }
  const parse = () => withUnit(cursor, parseExpr);
  const parsed =
    attempt(cursor, parse) ??
    ((entered.get(cursor) ?? 0) > before + 1
      ? reserved(cursor, parse)
      : undefined);
  if (parsed === undefined) {
    cursor.reset(start);
  }
  return parsed;
};
