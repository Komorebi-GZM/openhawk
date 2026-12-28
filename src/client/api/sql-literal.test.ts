import { describe, expect, it } from "@effect/vitest";

import { tokenize } from "../../server/hawkql/lexer.ts";
import { sqlLiteral } from "./sql.ts";

const decoded = (literal: string): string => {
  const strings = tokenize(`select ${literal} as v`).filter(
    (token) => token.kind === "string",
  );
  expect(strings).toHaveLength(1);
  return strings[0]?.text ?? "";
};

describe("sqlLiteral", () => {
  it.each([
    ["plain", "$pageview"],
    ["a quote", "it's"],
    ["a backslash", String.raw`a\b`],
    ["a trailing backslash", "end\\"],
    ["a backslash then a quote", String.raw`\'`],
    ["escape-looking text", String.raw`\n\t\x41\0`],
    ["doubled backslashes", String.raw`\\\\`],
    ["unicode", "héllo 🦅 漢字"],
  ])("round-trips %s exactly", (_name, value) => {
    expect(decoded(sqlLiteral(value))).toBe(value);
  });

  it("writes backslashes and quotes the way the server lexer reads them", () => {
    expect(sqlLiteral(String.raw`it's\done`)).toBe(String.raw`'it''s\\done'`);
  });

  it("leaves C1 characters as they are", () => {
    expect(sqlLiteral("a\u0085b")).toBe("'a\u0085b'");
  });
});
