import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";

it.effect("a backslash in LIKE makes % and _ ordinary on DuckDB", () =>
  Effect.gen(function* test() {
    const { rows } = yield* runInMemory(
      String.raw`SELECT event, event LIKE 'a\\%b', event NOT ILIKE 'A\\_B' FROM events ORDER BY event`,
      ["a%b", "aXb", "a_b"].map((event, index) =>
        record(index + 1, {}, { event }),
      ),
    );
    expect(rows).toEqual([
      ["a%b", true, true],
      ["aXb", false, true],
      ["a_b", false, false],
    ]);
  }),
);
