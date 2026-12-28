import { expect, it } from "@effect/vitest";
import { Result } from "effect";
import { RE2JS } from "re2js";

import { compileRe2, refuseLargeRe2, unitsOf } from "./re2.ts";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

it.each([
  ["copies of long text", `a{1000}b{1000}(?:x*${"A".repeat(900)}){1000}`],
  ["groups in groups", `(?:(?:(?:${"a?".repeat(100)}){10}){10}){10}`],
  ["optional copies", "a{0,1000}".repeat(99)],
  ["an empty quote", String.raw`(?:${"a?".repeat(100)})\Q\E{1000}`],
  ["large character classes", String.raw`\pL`.repeat(20_000)],
])(
  "refuses a pattern that would take too much memory: %s",
  (_name, pattern) => {
    expect(() => compileRe2(pattern)).toThrow("pattern too large");
  },
);

it("keeps many patterns with a large class in little memory", () => {
  const patterns = Array.from({ length: 40 }, () => String.raw`^[\p{L}]{900}`);
  expect(() => {
    refuseLargeRe2(patterns);
  }).not.toThrow();
  const before = process.memoryUsage().arrayBuffers;
  const compiled = patterns.map((pattern) => compileRe2(pattern));
  const grown = process.memoryUsage().arrayBuffers - before;
  expect(
    compiled.every((pattern) => pattern.matcher("é".repeat(900)).matches()),
  ).toBe(true);
  expect(grown).toBeLessThan(50 * 1024 * 1024);
});

it("compiles a pattern with two IDs", () => {
  const id = "0197f0a2-5b1c-7d3e-8f4a-0123456789ab";
  expect(
    compileRe2(`/orgs/${UUID}/projects/${UUID}`)
      .matcher(`/orgs/${id}/projects/${id}`)
      .matches(),
  ).toBe(true);
});

it.each([
  "a{0,1000}",
  "a{0,1000}".repeat(40),
  "^https?://[^/]{1,255}/orders/[0-9]{1,12}(?:/[a-z-]{0,64})*$",
  "(?i)^[a-z0-9._%+-]{1,64}@(?:[a-z0-9-]{1,63}[.]){1,8}[a-z]{2,}$",
  "(?:[0-9]{1,3}[.]){3}[0-9]{1,3}",
])("still compiles %s", (pattern) => {
  expect(() => compileRe2(pattern)).not.toThrow();
});

const START_AND_END = 2;
const compiledUnits = (pattern: string) =>
  RE2JS.compile(pattern).programSize() - START_AND_END;

it.each([
  "a?",
  "a*",
  "a+",
  "a{3,}",
  "a{0,}",
  "a{0,5}",
  "[a-z]{2,40}?",
  "(a{2,3}){4,5}",
  "(?:(?:a?){3}){3,}",
  "(?i)(?:k{0,10}b?){3,}",
  "(?:(?:a{0,9}){0,9}){0,9}",
  "(?:(|a)()){5}",
  "(?:^*(a?)*){5}",
])("counts at least the units that re2js makes of %s", (pattern) => {
  expect(unitsOf(pattern)).toBeGreaterThanOrEqual(compiledUnits(pattern));
});

const ATOMS = String.raw`a k é - . ^ $ [a-z] [^/] []a] \d \W \b \. \pL \p{Greek} \x{41} \101 \Qa.b\E \Q\E (?:) () (a|) (|a) ^*`;
const OPENINGS = "( (?: (?i: (?s-i: (?U:";
const REPEATS = "* + ? *? +? ?? {3} {0,} {3,} {0,1} {2,7} {0,40} {12,30}?";

it("never counts fewer units than re2js makes of random patterns", () => {
  let seed = 1;
  const below = (most: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 1;
    return (seed >>> 8) % most;
  };
  const one = (list: string) => {
    const all = list.split(" ");
    return all[below(all.length)] ?? "";
  };
  const made = (depth: number): string =>
    Array.from({ length: 1 + below(4) }, () => {
      const inner =
        depth > 0 && below(3) === 0
          ? `${one(OPENINGS)}${made(depth - 1)})`
          : one(ATOMS);
      return `${inner}${below(2) === 0 ? one(REPEATS) : ""}`;
    }).join(below(4) === 0 ? "|" : "");
  const small = Array.from({ length: 5000 }, () => made(4)).filter((pattern) =>
    Result.isSuccess(Result.try(() => compiledUnits(pattern))),
  );
  expect(small.length).toBeGreaterThan(3000);
  expect(
    small.filter((pattern) => unitsOf(pattern) < compiledUnits(pattern)),
  ).toEqual([]);
});
