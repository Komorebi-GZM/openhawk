import type { Position } from "./errors.ts";
import { invalidQuery } from "./errors.ts";

const WHITESPACE: ReadonlySet<number> = new Set([
  32, 133, 160, 5760, 8232, 8233, 8239, 8287, 12_288, 65_279,
]);

const isWhitespace = (char: string): boolean => {
  const code = char.codePointAt(0) ?? -1;
  return (
    WHITESPACE.has(code) ||
    (code >= 9 && code <= 13) ||
    (code >= 8192 && code <= 8202)
  );
};

const lineEnd = (text: string, from: number): number => {
  let index = from;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === "\n" || char === "\r") {
      return index + 1;
    }
    index += 1;
  }
  return text.length;
};

const DIGIT = /[0-9]/u;

const commentEnd = (
  text: string,
  index: number,
  at: (offset: number) => Position,
): number | undefined => {
  const two = text.slice(index, index + 2);
  if (two === "/*") {
    const close = text.indexOf("*/", index + 2);
    if (close === -1) {
      throw invalidQuery(
        "unclosed_comment",
        "A /* comment isn't closed with */.",
        at(index),
      );
    }
    return close + 2;
  }
  const lineComment =
    two === "--" ||
    two === "//" ||
    (text.charAt(index) === "#" && !DIGIT.test(text.charAt(index + 1)));
  return lineComment ? lineEnd(text, index) : undefined;
};

export const skipTrivia = (
  text: string,
  index: number,
  at: (offset: number) => Position,
): number => {
  let next = index;
  while (next < text.length) {
    if (isWhitespace(text.charAt(next))) {
      next += 1;
    } else {
      const end = commentEnd(text, next, at);
      if (end === undefined) {
        return next;
      }
      next = end;
    }
  }
  return next;
};
