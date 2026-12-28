import type { Bound } from "./basin-values.ts";
import {
  basinDate,
  basinTimestamp,
  checkNumber,
  refuse,
} from "./basin-values.ts";

const LITERAL = /'(?:''|[^'])*'/gu;
const HOLE = String.raw`\uE000\d+\uE000`;
const ONE_HOLE = new RegExp(`^${HOLE}$`, "u");
const COLUMN = String.raw`"[^"]+"\."timestamp"`;
const DATE = String.raw`CAST\(${COLUMN} AS DATE\)`;
const OPERATOR = String.raw`(?:<=|>=|<>|!=|=|<|>)`;
const MIRROR = new Map([
  ["<", ">"],
  ["<=", ">="],
  [">", "<"],
  [">=", "<="],
]);
const DIVISION_BY_ZERO =
  /(?:^|[^\w."\uE000])(?:\(\s*-\s*\d+\s*\)|-?\d+)\s*%\s*0(?![\w.])/u;
const BOUNDARY = /^(?:\s+(?:AND|OR|THEN|ELSE|WHEN|END)\b|\s*[),])/iu;

const masked = (sql: string) => {
  const texts: string[] = [];
  const hole = (literal: string) => {
    texts.push(literal);
    return `\uE000${texts.length - 1}\uE000`;
  };
  const literalOf = (found: string) => texts[Number(found.slice(1, -1))] ?? "";
  return {
    sql: sql.replaceAll(LITERAL, hole),
    hole,
    text: (found: string) =>
      literalOf(found).slice(1, -1).replaceAll("''", "'"),
    restore: (text: string) =>
      text.replaceAll(new RegExp(HOLE, "gu"), literalOf),
  };
};

type Masked = ReturnType<typeof masked>;
type Coerce = (text: string) => Bound;

const operandEnd = (sql: string, from: number, stop: RegExp) => {
  let depth = 0;
  for (let index = from; index < sql.length; index += 1) {
    const char = sql.charAt(index);
    if (depth === 0 && (char === ")" || stop.test(sql.slice(index)))) {
      return index;
    }
    depth += char === "(" ? 1 : 0;
    depth -= char === ")" ? 1 : 0;
  }
  return sql.length;
};

const scanned = (
  sql: string,
  start: RegExp,
  rewrite: (
    found: RegExpExecArray,
    after: number,
  ) => { readonly text: string; readonly end: number },
) => {
  let result = "";
  let from = 0;
  for (let found = start.exec(sql); found !== null; found = start.exec(sql)) {
    if (found.index >= from) {
      const { text, end } = rewrite(found, found.index + found[0].length);
      result += sql.slice(from, found.index) + text;
      from = end;
      start.lastIndex = end;
    }
  }
  return result + sql.slice(from);
};

const compared = (
  holes: Masked,
  sql: string,
  operand: string,
  coerce: Coerce,
) => {
  const compare = (left: string, operator: string, found: string) => {
    const bound = coerce(holes.text(found));
    if (bound.exact) {
      return `${left} ${operator} ${holes.hole(bound.floor)}`;
    }
    if (operator === "=") {
      return `(${left} <> ${left})`;
    }
    if (operator === "<>" || operator === "!=") {
      return `(${left} = ${left})`;
    }
    const upper = operator === "<" || operator === ">=";
    return `${left} ${operator} ${holes.hole(upper ? bound.ceil : bound.floor)}`;
  };
  return sql
    .replaceAll(
      new RegExp(`(${operand})\\s*(${OPERATOR})\\s*(${HOLE})`, "gu"),
      (_whole, left: string, operator: string, found: string) =>
        compare(left, operator, found),
    )
    .replaceAll(
      new RegExp(`(${HOLE})\\s*(${OPERATOR})\\s*(${operand})`, "gu"),
      (_whole, found: string, operator: string, right: string) =>
        compare(right, MIRROR.get(operator) ?? operator, found),
    );
};

const between = (
  holes: Masked,
  sql: string,
  operand: string,
  coerce: Coerce,
) => {
  const edge = (text: string, side: "floor" | "ceil") =>
    ONE_HOLE.test(text) ? holes.hole(coerce(holes.text(text))[side]) : text;
  return scanned(
    sql,
    new RegExp(`${operand}\\s+(?:NOT\\s+)?BETWEEN\\s+`, "giu"),
    (found, after) => {
      const lowEnd = operandEnd(sql, after, /^\s+AND\s/iu);
      const low = sql.slice(after, lowEnd);
      const and = /^\s+AND\s+/iu.exec(sql.slice(lowEnd))?.[0] ?? "";
      const highFrom = lowEnd + and.length;
      const highEnd = operandEnd(sql, highFrom, BOUNDARY);
      const high = sql.slice(highFrom, highEnd);
      return {
        text: `${found[0]}${edge(low, "ceil")}${and}${edge(high, "floor")}`,
        end: highEnd,
      };
    },
  );
};

const inList = (holes: Masked, sql: string, operand: string, coerce: Coerce) =>
  scanned(
    sql,
    new RegExp(`(${operand})\\s+(NOT\\s+)?IN\\s*\\(`, "giu"),
    (found, after) => {
      const entries: string[] = [];
      let at = after;
      for (;;) {
        const end = operandEnd(sql, at, /^,/u);
        entries.push(sql.slice(at, end));
        at = end + 1;
        if (sql.charAt(end) !== ",") {
          break;
        }
      }
      const kept = entries.flatMap((entry) => {
        if (!ONE_HOLE.test(entry.trim())) {
          return [entry];
        }
        const bound = coerce(holes.text(entry.trim()));
        return bound.exact ? [holes.hole(bound.floor)] : [];
      });
      const left = found[1] ?? "";
      const never = found[2] === undefined ? "<>" : "=";
      return {
        text:
          kept.length > 0
            ? `${found[0]}${kept.join(", ")})`
            : `(${left} ${never} ${left})`,
        end: at,
      };
    },
  );

const typed = (holes: Masked, sql: string, operand: string, coerce: Coerce) =>
  compared(
    holes,
    inList(holes, between(holes, sql, operand, coerce), operand, coerce),
    operand,
    coerce,
  );

export const basinLiterals = (sql: string): string => {
  const holes = masked(sql);
  const checked = typed(
    holes,
    typed(holes, holes.sql, DATE, basinDate),
    COLUMN,
    basinTimestamp,
  );
  if (DIVISION_BY_ZERO.test(checked)) {
    refuse("Division by zero");
  }
  for (const [, found = "", type = ""] of checked.matchAll(
    new RegExp(`CAST\\((${HOLE}) AS (BIGINT|DOUBLE)\\)`, "gu"),
  )) {
    checkNumber(holes.text(found), type);
  }
  return holes.restore(checked);
};
