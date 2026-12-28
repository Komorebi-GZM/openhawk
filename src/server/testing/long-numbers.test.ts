import { describe, expect, it } from "@effect/vitest";

import { constant } from "../hawkql/compile/context.ts";
import { typedConstants } from "../hawkql/compile/typed-constants.ts";
import { lowered, ty } from "../hawkql/compile/types.ts";
import { readOptions } from "../ingest/capture-v1-options.ts";

const BEFORE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu;
const LETTERS = ["0", "1", ".", "e", "E", "+", "-", "x"];
const LONGEST = 5;
const LONG = `${"1".repeat(400_000)}x`;
const TIMEOUT = 30_000;

const textsOf = (length: number): readonly string[] =>
  length === 0
    ? [""]
    : LETTERS.flatMap((letter) =>
        textsOf(length - 1).map((text) => letter + text),
      );

const texts = Array.from({ length: LONGEST + 1 }, (_item, length) =>
  textsOf(length),
).flat();

const optionBefore = (text: string) => {
  if (text === "") {
    return "none";
  }
  const number = BEFORE.test(text) ? Number(text) : Number.NaN;
  return Number.isFinite(number) ? number !== 0 : "refused";
};

const optionOf = (text: string) => {
  const options = readOptions({ cookieless_mode: text });
  return options === undefined
    ? "refused"
    : (options.flags["cookieless_mode"] ?? "none");
};

const comparedAs = (text: string) => {
  try {
    const [, { sql }] = typedConstants(
      lowered(constant(1), ty("float")),
      lowered(constant(text), ty("string")),
    );
    return sql;
  } catch {
    return "refused";
  }
};

describe("text read as a number", () => {
  it("is accepted and refused as before in an event's options", () => {
    expect(texts.map((text) => [text, optionOf(text)])).toEqual(
      texts.map((text) => [text, optionBefore(text)]),
    );
  });

  it("is accepted and refused as before in a comparison in SQL", () => {
    expect(texts.map((text) => [text, comparedAs(text)])).toEqual(
      texts.map((text) => [
        text,
        BEFORE.test(text) ? constant(Number(text)) : "refused",
      ]),
    );
  });

  it("is read in one pass when it is long", { timeout: TIMEOUT }, () => {
    expect(optionOf(LONG)).toBe("refused");
  });

  it("is read in one pass in SQL too", { timeout: TIMEOUT }, () => {
    expect(comparedAs(LONG)).toBe("refused");
  });
});
