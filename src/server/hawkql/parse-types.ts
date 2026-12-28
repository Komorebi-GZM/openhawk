import type { Cursor } from "./cursor.ts";
import { KEYWORDS, nameOf } from "./cursor.ts";
import { UNITS } from "./parse-interval.ts";

export const typeName = (cursor: Cursor): string => {
  const parts = [nameOf(cursor, "a type name")];
  if (cursor.isOp("(")) {
    cursor.unsupported("parameterized types");
  }
  return parts.join(" ");
};

const CAST_KEYWORDS: ReadonlySet<string> = new Set([
  ...UNITS.keys(),
  "DATE",
  "TIME",
  "TIMESTAMP",
  "INTERVAL",
]);

export const castTypeName = (cursor: Cursor): string => {
  const type = cursor.peek();
  if (
    type.kind === "word" &&
    KEYWORDS.has(type.upper) &&
    !CAST_KEYWORDS.has(type.upper)
  ) {
    return cursor.fail("syntax_error", `${type.upper} isn't a type name.`);
  }
  return typeName(cursor);
};
