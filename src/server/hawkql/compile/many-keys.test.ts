import { expect, it } from "@effect/vitest";

import { duckDb } from "../engines/duckdb.ts";
import { ENV, rejection } from "./testing.ts";

const BUDGET_MS = 1500;

const listed = (item: (at: number) => string) =>
  Array.from({ length: 1000 }, (_unused, at) => item(at)).join(", ");

const WIDE = `'${"x".repeat(90)}' AS a, concat(a${", a".repeat(98)}) AS b, concat(b${", b".repeat(98)}) AS c`;

it.each([
  [
    "DISTINCT",
    `SELECT DISTINCT ${WIDE}, ${listed((at) => `concat(c, ${at})`)} FROM events`,
  ],
  [
    "GROUP BY",
    `SELECT ${WIDE}, count() FROM events GROUP BY ${listed((at) => `concat(c, ${at})`)}`,
  ],
  [
    "windows",
    `SELECT ${WIDE}, ${listed((at) => `row_number() OVER (ORDER BY concat(event, c, ${at}))`)} FROM (SELECT event FROM events ORDER BY event) LIMIT 5`,
  ],
  [
    "DISTINCT over a GROUP BY",
    `SELECT DISTINCT ${listed((at) => `k${at}`)} FROM (SELECT ${WIDE}, ${listed((at) => `max(concat(event, c, ${at})) AS k${at}`)}, count() AS n FROM events GROUP BY event) ORDER BY n`,
  ],
])(
  "refuses many keys that are too much SQL together at once: %s",
  (_name, text) => {
    for (const engine of [ENV.engine, duckDb(ENV.engine.tables)]) {
      const started = performance.now();
      expect(rejection(text, { engine })).toBe("too_complex");
      expect(performance.now() - started).toBeLessThan(BUDGET_MS);
    }
  },
);
