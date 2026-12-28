import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { rejection } from "../hawkql/compile/testing.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const TEXTS = [
  "aXb",
  String.raw`a\Xb`,
  String.raw`a\\Xb`,
  "a%b",
  String.raw`a\%b`,
  "a_b",
  "a\\",
  String.raw`a\zz`,
  "aé",
  String.raw`a\é`,
];

const CASES = [
  [String.raw`a\Xb`, [String.raw`a\Xb`]],
  [String.raw`a\\Xb`, [String.raw`a\Xb`]],
  [String.raw`a\\\Xb`, [String.raw`a\\Xb`]],
  [String.raw`a\%b`, ["a%b"]],
  [String.raw`a\\\%b`, [String.raw`a\%b`]],
  [String.raw`a\_b`, ["a_b"]],
  [String.raw`a\é`, [String.raw`a\é`]],
  [String.raw`%\\`, ["a\\"]],
  [String.raw`%\X%`, [String.raw`a\Xb`, String.raw`a\\Xb`]],
] as const;

const quoted = (text: string) => `'${text.replaceAll("\\", String.raw`\\`)}'`;

describe("a backslash in LIKE gives ClickHouse 26.9's answers", () => {
  it.effect.each(
    CASES.flatMap(([pattern, matches]) =>
      ["LIKE", "ILIKE", "NOT LIKE", "NOT ILIKE"].map(
        (operator) => [operator, pattern, matches] as const,
      ),
    ),
  )("%s %s", ([operator, pattern, matches]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT properties.x, properties.x ${operator} ${quoted(pattern)}, properties.x ${operator} properties.pattern FROM events`,
        TEXTS.map((x, index) => record(index + 1, { x, pattern })),
      );
      const expected = TEXTS.map((text) => {
        const answer =
          matches.some((match) => match === text) ===
          !operator.startsWith("NOT");
        return [text, answer, answer];
      });
      expect(rows).toHaveLength(TEXTS.length);
      expect(rows).toEqual(expect.arrayContaining(expected));
    }),
  );

  it.each(["LIKE", "ILIKE", "NOT LIKE", "NOT ILIKE"])(
    "refuses %s with a single backslash at the end, as ClickHouse does",
    (operator) => {
      expect(
        rejection(`SELECT event ${operator} ${quoted("a\\")} FROM events`),
      ).toBe("invalid_argument");
    },
  );
});
