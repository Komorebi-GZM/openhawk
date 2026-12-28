import { lastWhere } from "../errors/search.ts";
import type { Position } from "./errors.ts";
import { invalidQuery } from "./errors.ts";
import { unsafeCharacter } from "./literal.ts";
import { skipTrivia } from "./trivia.ts";

type TokenKind = "word" | "qident" | "string" | "number" | "op" | "eof";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly upper: string;
  readonly position: Position;
}

export const MAX_QUERY_LENGTH = 65_536;
const MAX_TOKENS = 20_000;

const OPERATORS = [
  "=~*",
  "!~*",
  "<=>",
  "::",
  "<>",
  "!=",
  "<=",
  ">=",
  "==",
  "=~",
  "!~",
  "~*",
  "||",
  "??",
  "->",
  ":=",
  "?.",
  "=",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "%",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  ",",
  ".",
  "?",
  ":",
  ";",
  "~",
] as const;

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["b", "\b"],
  ["f", "\f"],
  ["r", "\r"],
  ["n", "\n"],
  ["t", "\t"],
  ["0", ""],
  ["a", "\u0007"],
  ["v", "\v"],
  ["\\", "\\"],
]);

const commonEscapes = (text: string): string => {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const replacement =
      text.charAt(index) === "\\"
        ? ESCAPES.get(text.charAt(index + 1))
        : undefined;
    if (replacement === undefined) {
      result += text.charAt(index);
      index += 1;
    } else {
      result += replacement;
      index += 2;
    }
  }
  return result;
};

const unquote = (raw: string): string => {
  const quote = raw.charAt(0);
  return commonEscapes(
    raw
      .slice(1, -1)
      .replaceAll(quote + quote, quote)
      .replaceAll(`\\${quote}`, quote),
  );
};

const WORD_START = /[A-Za-z_$]/u;
const WORD_PART = /[A-Za-z0-9_$]/u;
const DIGIT = /[0-9]/u;

const describe = (char: string): string => {
  const code = char.codePointAt(0) ?? 0;
  const hex = code.toString(16).toUpperCase().padStart(4, "0");
  return code >= 0x21 && code <= 0x7e
    ? `Unexpected character '${char}' (U+${hex})`
    : `Unexpected character U+${hex}`;
};

const positionsOf = (text: string): ((offset: number) => Position) => {
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charAt(index) === "\n") {
      lineStarts.push(index + 1);
    }
  }
  return (offset) => {
    const line =
      lastWhere(
        0,
        lineStarts.length - 1,
        (at) => (lineStarts[at] ?? 0) <= offset,
      ) ?? 0;
    return {
      offset,
      line: line + 1,
      column: offset - (lineStarts[line] ?? 0) + 1,
    };
  };
};

interface Scan {
  readonly text: string;
  readonly at: (offset: number) => Position;
}

const HEX = /^[0-9A-Fa-f]{2}$/u;
const COMMON_ESCAPES = new Set("bfrnt0av\\");

const KNOWN_ESCAPES = String.raw`\b \f \r \n \t \0 \a \v \\ \xHH`;
const quoteEscape = (quote: string): string => (quote === "`" ? "'" : quote);

const escapeLength = (quote: string, text: string, index: number): number => {
  const next = text.charAt(index + 1);
  if (COMMON_ESCAPES.has(next)) {
    return 2;
  }
  if (
    (next === "x" || next === "X") &&
    HEX.test(text.slice(index + 2, index + 4))
  ) {
    return 4;
  }
  return next === quoteEscape(quote) ? 2 : 0;
};

const quotedEnd = (scan: Scan, start: number): number => {
  const quote = scan.text.charAt(start);
  let index = start + 1;
  while (index < scan.text.length) {
    const char = scan.text.charAt(index);
    if (char === "\\") {
      const length = escapeLength(quote, scan.text, index);
      if (length === 0) {
        throw invalidQuery(
          "bad_escape",
          `HawkQL knows the escapes ${KNOWN_ESCAPES} and \\${quoteEscape(quote)}; write \\\\ for a backslash.`,
          scan.at(index),
        );
      }
      index += length;
    } else if (char === quote && scan.text.charAt(index + 1) === quote) {
      index += 2;
    } else if (char === quote) {
      return index + 1;
    } else {
      index += 1;
    }
  }
  throw invalidQuery("unclosed_quote", "A quote isn't closed.", scan.at(start));
};

const numberEnd = (scan: Scan, start: number): number => {
  const { text } = scan;
  const prefix = text.slice(start, start + 2).toLowerCase();
  if (["0x", "0b", "0o"].includes(prefix)) {
    throw invalidQuery(
      "unsupported_number",
      `HawkQL takes plain decimal numbers only; ${prefix} literals aren't supported.`,
      scan.at(start),
    );
  }
  let index = start;
  while (DIGIT.test(text.charAt(index))) {
    index += 1;
  }
  if (text.charAt(index) === "." && DIGIT.test(text.charAt(index + 1))) {
    index += 1;
    while (DIGIT.test(text.charAt(index))) {
      index += 1;
    }
  }
  const exponent = /^[eE][+-]?[0-9]+/u.exec(text.slice(index));
  if (exponent !== null) {
    index += exponent[0].length;
  }
  if (WORD_PART.test(text.charAt(index))) {
    throw invalidQuery(
      "bad_number",
      "A number runs into a name.",
      scan.at(start),
    );
  }
  return index;
};

const startsNumber = (
  text: string,
  index: number,
  previous?: Token,
): boolean => {
  const char = text.charAt(index);
  if (DIGIT.test(char)) {
    return true;
  }
  const afterOperand =
    previous !== undefined &&
    (previous.kind === "word" ||
      previous.kind === "qident" ||
      (previous.kind === "op" && [")", "]"].includes(previous.text)));
  return char === "." && DIGIT.test(text.charAt(index + 1)) && !afterOperand;
};

const tokenAt = (
  scan: Scan,
  index: number,
  previous?: Token,
): [Token, number] => {
  const { text } = scan;
  const char = text.charAt(index);
  const position = scan.at(index);
  if (char === "'" || char === '"' || char === "`") {
    const end = quotedEnd(scan, index);
    const kind = char === "'" ? "string" : "qident";
    const value = unquote(text.slice(index, end));
    const unsafe = unsafeCharacter(value);
    if (unsafe !== undefined) {
      throw invalidQuery("unsupported_character", unsafe, position);
    }
    return [{ kind, text: value, upper: "", position }, end];
  }
  if (startsNumber(text, index, previous)) {
    const end = numberEnd(scan, index);
    return [
      { kind: "number", text: text.slice(index, end), upper: "", position },
      end,
    ];
  }
  if (WORD_START.test(char)) {
    let end = index + 1;
    while (WORD_PART.test(text.charAt(end))) {
      end += 1;
    }
    const word = text.slice(index, end);
    if ((word === "f" || word === "F") && text.charAt(end) === "'") {
      throw invalidQuery(
        "unsupported_syntax",
        "HawkQL doesn't support f'…' template strings; use concat(…).",
        position,
      );
    }
    if (word.includes("$$")) {
      throw invalidQuery(
        "forbidden_dollar_quote",
        "Dollar quoting ($$) isn't allowed.",
        position,
      );
    }
    return [
      { kind: "word", text: word, upper: word.toUpperCase(), position },
      end,
    ];
  }
  if (char === ";" && skipTrivia(text, index + 1, scan.at) < text.length) {
    throw invalidQuery(
      "forbidden_semicolon",
      "HawkQL runs one statement; nothing can follow the closing ';'.",
      position,
    );
  }
  const op = OPERATORS.find((candidate) => text.startsWith(candidate, index));
  if (op === undefined) {
    throw invalidQuery("unexpected_character", describe(char), position);
  }
  return [{ kind: "op", text: op, upper: op, position }, index + op.length];
};

export const tokenize = (text: string): readonly Token[] => {
  if (text.length > MAX_QUERY_LENGTH) {
    throw invalidQuery(
      "query_too_long",
      `A query can be at most ${MAX_QUERY_LENGTH} characters long.`,
    );
  }
  const scan: Scan = { text, at: positionsOf(text) };
  const tokens: Token[] = [];
  let index = skipTrivia(text, 0, scan.at);
  while (index < text.length) {
    const [token, end] = tokenAt(scan, index, tokens.at(-1));
    if (tokens.length >= MAX_TOKENS) {
      throw invalidQuery(
        "query_too_long",
        `A query can have at most ${MAX_TOKENS} tokens.`,
        token.position,
      );
    }
    tokens.push(token);
    index = skipTrivia(text, end, scan.at);
  }
  tokens.push({
    kind: "eof",
    text: "",
    upper: "",
    position: scan.at(text.length),
  });
  return tokens;
};
