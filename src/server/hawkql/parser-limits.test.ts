import { describe, expect, it } from "@effect/vitest";

import type { Expr, Select, SelectQuery } from "./ast.ts";
import { HawkQLError } from "./errors.ts";
import { tokenize } from "./lexer.ts";
import { parse } from "./parser.ts";

const select = (query: SelectQuery): Select => {
  if (query.kind !== "select") {
    throw new Error(`expected a select, got ${query.kind}`);
  }
  return query;
};

const failure = (text: string): HawkQLError => {
  try {
    parse(text);
  } catch (error) {
    if (error instanceof HawkQLError) {
      return error;
    }
    throw error;
  }
  throw new Error(`expected ${JSON.stringify(text)} to fail`);
};

const quickest = (run: () => unknown): number =>
  Math.min(
    ...Array.from({ length: 3 }, () => {
      const started = performance.now();
      run();
      return performance.now() - started;
    }),
  );

describe("structure limits", () => {
  it("caps AST height, not just parser recursion", () => {
    const chain = `select ${Array.from({ length: 5000 }, () => "1").join("+")}`;
    expect(failure(chain).code).toBe("too_complex");
    const indexes = `select a${"[1]".repeat(500)}`;
    expect(failure(indexes).code).toBe("too_complex");
  });

  it("keeps long AND/OR chains flat and legal", () => {
    const terms = Array.from(
      { length: 1000 },
      (_unused, index) => `a = ${index}`,
    );
    const query = select(parse(`select 1 from t where ${terms.join(" and ")}`));
    expect(query.where).toMatchObject({ kind: "logical", op: "and" });
  });

  it.each([
    ["a and b and c or d or e and f", "((a&b&c)|d|(e&f))"],
    ["(a and b) and c and (d and e)", "(a&b&c&(d&e))"],
    ["(a or b) or c and d", "(a|b|(c&d))"],
    ["not a and b or not c", "((!a&b)|!c)"],
  ])("groups the terms of %s", (text, shape) => {
    const shapeOf = (expr: Expr | undefined): string => {
      if (expr?.kind === "logical") {
        const terms = expr.exprs.map((term) => shapeOf(term));
        return `(${terms.join(expr.op === "and" ? "&" : "|")})`;
      }
      if (expr?.kind === "not") {
        return `!${shapeOf(expr.expr)}`;
      }
      return expr?.kind === "field" ? expr.chain.join(".") : "";
    };
    const query = select(parse(`select 1 from t where ${text}`));
    expect(shapeOf(query.where)).toBe(shape);
  });

  it("reads a long AND chain after many INTERVALs in time", () => {
    const chain = Array.from({ length: 9900 }, () => "a").join(" and ");
    const text = `select ${"interval - ".repeat(20)}${chain}, day`;
    expect(quickest(() => parse(text))).toBeLessThan(1000);
  });

  it("finds each token's line in time in a text of many lines", () => {
    const text = `${"1,".repeat(9999)}1${"\n".repeat(45_000)}`;
    expect(quickest(() => tokenize(text))).toBeLessThan(100);
    const lines = tokenize("a\n\n b\nc").map(({ position }) => position);
    expect(lines).toEqual([
      { offset: 0, line: 1, column: 1 },
      { offset: 4, line: 3, column: 2 },
      { offset: 6, line: 4, column: 1 },
      { offset: 7, line: 4, column: 2 },
    ]);
  });

  it.each([
    "with a as (select 1 as x) select x from a union all select 2",
    "with a as (select 1 as x) (select x from a union all select 2)",
    "(with a as (select 1 as x) select x from a) union all (select 2)",
  ])("binds a leading WITH to the first SELECT, as HogQL does: %s", (text) => {
    const query = parse(text);
    expect(query.kind).toBe("unionAll");
    expect(query.ctes).toEqual([]);
    if (query.kind === "unionAll") {
      expect(query.selects.map((member) => member.ctes.length)).toEqual([1, 0]);
    }
  });

  it("refuses nested WITH lists with a 400", () => {
    expect(
      failure("with a as (select 1) ((with b as (select 2) select 1))").code,
    ).toBe("unsupported_syntax");
  });
});

describe("parser fuzz", () => {
  it("returns an AST or a 400 for 20,000 random token strings", () => {
    const pool = [
      "select",
      "from",
      "where",
      "group",
      "by",
      "order",
      "limit",
      "offset",
      "union",
      "all",
      "with",
      "as",
      "join",
      "left",
      "on",
      "and",
      "or",
      "not",
      "in",
      "is",
      "null",
      "between",
      "case",
      "when",
      "then",
      "else",
      "end",
      "cast",
      "interval",
      "day",
      "(",
      ")",
      "[",
      "]",
      "{",
      "}",
      ",",
      ".",
      "*",
      "+",
      "-",
      "/",
      "=",
      "<",
      ">=",
      "!=",
      "?",
      ":",
      "::",
      "||",
      ";",
      "'x'",
      "'it''s'",
      "1",
      "2.5",
      "0",
      "a",
      "b",
      "events",
      "properties",
      "$browser",
      "count",
      "sum",
      "over",
      "partition",
      "distinct",
      "`q`",
      '"d"',
      "--",
      "#",
      "\\",
      "e1",
      "true",
      "filters",
    ];
    let seed = 7;
    const random = (limit: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 1;
      return seed % limit;
    };
    let parsed = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const length = 1 + random(14);
      const words = Array.from(
        { length },
        () => pool[random(pool.length)] ?? "",
      );
      const text =
        random(3) === 0 ? words.join(" ") : `select ${words.join(" ")}`;
      try {
        parse(text);
        parsed += 1;
      } catch (error) {
        if (!(error instanceof HawkQLError) || error.status !== 400) {
          throw new Error(`${JSON.stringify(text)} threw ${String(error)}`, {
            cause: error,
          });
        }
      }
    }
    expect(parsed).toBeGreaterThan(100);
  });
});
