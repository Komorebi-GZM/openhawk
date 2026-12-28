import type { ConstantValue, Expr, IntervalUnit } from "./ast.ts";
import { internal, invalidQuery } from "./errors.ts";

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

const unprintable = (value: string): string | undefined =>
  value.match(/\p{Cc}/gu)?.find((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code === 0 || code >= 0x80;
  });
// The lake lexer rejects `\` even inside quotes, so it and the C0 controls are spliced in as chr(n).
const SPLICED = /[\\\p{Cc}]/gu;

export const unsafeCharacter = (value: string): string | undefined => {
  if (!value.isWellFormed()) {
    return "Strings can't contain unpaired UTF-16 surrogates.";
  }
  const bad = unprintable(value);
  if (bad === undefined) {
    return undefined;
  }
  const code = (bad.codePointAt(0) ?? 0)
    .toString(16)
    .toUpperCase()
    .padStart(4, "0");
  return `Strings can't contain control character U+${code} in HawkQL.`;
};

const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

const renderString = (value: string): string => {
  const parts: string[] = [];
  let start = 0;
  for (const match of value.matchAll(SPLICED)) {
    if ((match[0].codePointAt(0) ?? 0) >= 0x80) {
      continue;
    }
    if (match.index > start) {
      parts.push(quoted(value.slice(start, match.index)));
    }
    parts.push(`chr(${(match[0].codePointAt(0) ?? 0).toString()})`);
    start = match.index + 1;
  }
  if (parts.length === 0) {
    return quoted(value);
  }
  if (start < value.length) {
    parts.push(quoted(value.slice(start)));
  }
  return parts.length === 1 ? (parts[0] ?? "") : `concat(${parts.join(", ")})`;
};

export const stringLiteral = (value: string): string => {
  const unsafe = unsafeCharacter(value);
  if (unsafe !== undefined) {
    throw invalidQuery("unsupported_character", unsafe);
  }
  return renderString(value);
};

export const storedTextProblem = (value: string): string | undefined => {
  if (!value.isWellFormed()) {
    return "Text can't contain unpaired UTF-16 surrogates.";
  }
  return value.includes("\0")
    ? "Text can't contain control character U+0000."
    : undefined;
};

export const storedStringLiteral = (value: string): string => {
  if (storedTextProblem(value) !== undefined) {
    throw invalidQuery("unsupported_character", "Invalid stored text.");
  }
  return renderString(value);
};

export const integerLiteral = (value: bigint): string => {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw invalidQuery("number_out_of_range", "Integers must fit in 64 bits.");
  }
  return value < 0n ? `(${value.toString()})` : value.toString();
};

export const floatLiteral = (value: number): string => {
  if (!Number.isFinite(value)) {
    throw invalidQuery("number_out_of_range", "Numbers must be finite.");
  }
  if (Number.isInteger(value) && Math.abs(value) < 2 ** 53) {
    return value < 0 ? `(${value.toFixed(1)})` : value.toFixed(1);
  }
  const text = Number.isInteger(value)
    ? value.toExponential().replace("e+", "e")
    : String(value);
  return value < 0 ? `(${text})` : text;
};

export const constantLiteral = (value: ConstantValue): string => {
  if (value === null) {
    return "NULL";
  }
  if (typeof value === "string") {
    return stringLiteral(value);
  }
  if (typeof value === "bigint") {
    return integerLiteral(value);
  }
  if (typeof value === "number") {
    return floatLiteral(value);
  }
  return value ? "TRUE" : "FALSE";
};

const INTERVAL_SQL: Readonly<Record<IntervalUnit, [string, bigint]>> = {
  second: ["seconds", 1n],
  minute: ["minutes", 1n],
  hour: ["hours", 1n],
  day: ["days", 1n],
  week: ["days", 7n],
  month: ["months", 1n],
  quarter: ["months", 3n],
  year: ["years", 1n],
};

export const intervalLiteral = (value: Expr, unit: IntervalUnit): string => {
  if (value.kind !== "constant" || typeof value.value !== "bigint") {
    throw internal("an interval amount must be resolved to an integer");
  }
  const [name, factor] = INTERVAL_SQL[unit];
  return `INTERVAL '${(value.value * factor).toString()} ${name}'`;
};

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/u;

export const identifier = (name: string): string => {
  if (!IDENTIFIER.test(name) || name.length > 63) {
    throw internal("refusing to print an identifier");
  }
  return `"${name}"`;
};
