import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { Predicate } from "effect";

const CASED = /[A-Z\u0080-\u{10FFFF}]/gu;

export const lowered = (text: string): string =>
  text.replaceAll(CASED, (letter) =>
    letter === "\u0130" ? "i" : letter.toLowerCase(),
  );

const EXPONENT =
  /^(?<sign>-?)(?<whole>\d+)(?:\.(?<fraction>\d+))?e(?<power>[+-]\d+)$/u;

const numberText = (value: number): string => {
  const { sign, whole, fraction, power } =
    EXPONENT.exec(String(value))?.groups ?? {};
  if (whole === undefined) {
    return String(value);
  }
  const digits = `${whole}${fraction ?? ""}`;
  const point = whole.length + Number(power);
  return point > 0
    ? `${sign}${digits.padEnd(point, "0")}`
    : `${sign}0.${"0".repeat(-point)}${digits}`;
};

const encoder = new TextEncoder();

const byKey = ([left]: [string, unknown], [right]: [string, unknown]) => {
  const first = encoder.encode(left);
  const second = encoder.encode(right);
  if (first.length !== second.length) {
    return first.length - second.length;
  }
  const at = first.findIndex((byte, index) => byte !== second[index]);
  return at === -1 ? 0 : (first[at] ?? 0) - (second[at] ?? 0);
};

export const jsonbText = (value: unknown): string => {
  if (typeof value === "number") {
    return numberText(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => jsonbText(item)).join(", ")}]`;
  }
  if (Predicate.isObject(value)) {
    const fields = Object.entries(value)
      .toSorted(byKey)
      .map(([key, item]) => `${JSON.stringify(key)}: ${jsonbText(item)}`);
    return `{${fields.join(", ")}}`;
  }
  return JSON.stringify(value);
};

const TOKEN = /\\(?<escaped>[^])|(?<wildcard>[%_])|(?<literal>[^])/gu;
const SYNTAX = /[$()*+./?[\\\]^{|}]/gu;

const literally = (text: string) => text.replaceAll(SYNTAX, String.raw`\$&`);

export const ilike = (pattern: string): ((text: string) => boolean) => {
  const parts = [""];
  for (const { groups } of lowered(pattern).matchAll(TOKEN)) {
    if (groups?.["wildcard"] === "%") {
      parts.push("");
    } else {
      const next =
        groups?.["wildcard"] === "_"
          ? "[^]"
          : literally(groups?.["escaped"] ?? groups?.["literal"] ?? "");
      parts.push(`${parts.pop() ?? ""}${next}`);
    }
  }
  const [first = "", ...rest] = parts;
  const last = rest.pop();
  if (last === undefined) {
    const whole = new RegExp(`^${first}$`, "u");
    return (text) => whole.test(lowered(text));
  }
  const steps = [
    new RegExp(first, "uy"),
    ...rest.map((part) => new RegExp(part, "gu")),
  ];
  const end = new RegExp(`${last}$`, "u");
  return (text) => {
    const searched = lowered(text);
    let from = 0;
    for (const step of steps) {
      step.lastIndex = from;
      if (!step.test(searched)) {
        return false;
      }
      from = step.lastIndex;
    }
    return end.test(searched.slice(from));
  };
};

const longest = (pieces: readonly string[]): string =>
  pieces.toSorted((left, right) => right.length - left.length)[0] ?? "";

export const plainPart = (pattern: string): string =>
  longest(lowered(pattern).split(/[%\\_\u0080-\u{10FFFF}]/u));

export const plainWord = (text: string): string =>
  longest(lowered(text).split(/[^a-z]/u));

const asciiLowered = (text: SQLWrapper) =>
  sql`replace(replace(lower(${text}), char(304), 'i'), char(8490), 'k')`;

export const mayContain = (text: SQLWrapper, part: string) =>
  sql`instr(${asciiLowered(text)}, ${part}) > 0`;

export const mayContainAll = (text: SQLWrapper, parts: readonly string[]) =>
  sql`not exists (select 1 from json_each(${JSON.stringify(parts)}) part
    where instr(${asciiLowered(text)}, part.value) = 0)`;

export const mayContainAny = (text: SQLWrapper, parts: readonly string[]) =>
  sql`exists (select 1 from json_each(${JSON.stringify(parts)}) part
    where instr(${asciiLowered(text)}, part.value) > 0)`;
