// hogql-parser 1.3.85 parse_expr_json / parse_select_json
import { describe, expect, it } from "@effect/vitest";

import { HawkQLError } from "./errors.ts";
import { parse, parseExpression } from "./parser.ts";
import { canonicalExpr, canonicalQuery } from "./testing/canonical.ts";

const refusal = (text: string): { code: string; message: string } => {
  try {
    parseExpression(text);
  } catch (error) {
    if (error instanceof HawkQLError) {
      return { code: error.code, message: error.message };
    }
    throw error;
  }
  throw new Error(`expected ${JSON.stringify(text)} to fail`);
};

describe("INTERVAL like PostHog's parser", () => {
  it.each([
    ["INTERVAL '7 days'", "toIntervalDay(7)"],
    ["INTERVAL '01 day'", "toIntervalDay(1)"],
    ["INTERVAL '1 weeks'", "toIntervalWeek(1)"],
    ["INTERVAL '2 quarters'", "toIntervalQuarter(2)"],
    ["INTERVAL '3 years'", "toIntervalYear(3)"],
    ["INTERVAL '30 seconds'", "toIntervalSecond(30)"],
    ["INTERVAL 1 YYYY", "toIntervalYear(1)"],
    ["INTERVAL (3 + 4) DAY", "toIntervalDay((+ 3 4))"],
    ["INTERVAL 3 + 4 DAY", "toIntervalDay((+ 3 4))"],
    ["INTERVAL -1 DAY", "toIntervalDay(-1)"],
    ["INTERVAL - 1 DAY", "toIntervalDay(-1)"],
    ["INTERVAL -(2) DAY", "toIntervalDay((- 0 2))"],
    ["INTERVAL 1.5 DAY", "toIntervalDay(1.5)"],
    ["interval 1 day + 1", "(+ toIntervalDay(1) 1)"],
    [
      "now() - interval 1 day - interval 2 hour",
      "(- (- now() toIntervalDay(1)) toIntervalHour(2))",
    ],
    [
      "now() - interval '1 week' - interval '1 day'",
      "(- (- now() toIntervalWeek(1)) toIntervalDay(1))",
    ],
    ["INTERVAL '1 day' DAY", 'toIntervalDay("1 day")'],
    ["dateSub(now(), INTERVAL 1 DAY)", "dateSub(now() toIntervalDay(1))"],
    ["dateAdd('day', 7, now())", 'dateAdd("day" 7 now())'],
    ["addDays(today(), -10)", "addDays(today() -10)"],
  ])("reads %s", (text, tree) => {
    expect(canonicalExpr(parseExpression(text))).toBe(tree);
  });

  it.each([
    ["INTERVAL '1  day'", "Unsupported interval unit:  day"],
    [
      "INTERVAL ' 1 day'",
      "Unsupported interval count: '' is not a valid integer",
    ],
    ["INTERVAL '1 day '", "Unsupported interval unit: day "],
    [
      "INTERVAL '+1 day'",
      "Unsupported interval count: '+1' is not a valid integer",
    ],
    ["INTERVAL '1 Day'", "Unsupported interval unit: Day"],
    ["INTERVAL '1 yyyy'", "Unsupported interval unit: yyyy"],
    ["INTERVAL '1 day extra'", "Unsupported interval unit: day extra"],
    [
      "INTERVAL '1\tday'",
      "Unsupported interval type: must be in the format '<count> <unit>'",
    ],
  ])("refuses %s", (text, message) => {
    expect(refusal(text)).toEqual({ code: "bad_interval", message });
  });

  it("reads a lone interval as a column name", () => {
    expect(canonicalQuery(parse("select interval from events"))).toBe(
      '(select [f["interval"]] from[(t["events"])])',
    );
  });

  it("stays linear on long INTERVAL chains", () => {
    const chain = Array.from({ length: 100 }, (_unused, index) =>
      index % 2 === 0 ? `interval '${index} day'` : `interval ${index} hour`,
    );
    const started = Date.now();
    expect(() => parseExpression(`now() - ${chain.join(" - ")}`)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("gives up on deliberately ambiguous nesting", () => {
    const nested = `${"interval ".repeat(60)}x${" second".repeat(30)}`;
    const started = Date.now();
    expect(["too_complex", "syntax_error", "too_deeply_nested"]).toContain(
      refusal(nested).code,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
