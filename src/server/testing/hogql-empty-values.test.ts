import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const ENGINES = [
  ["R2 SQL's stand-in", runOnStandIn],
  ["DuckDB", runInMemory],
] as const;

describe.each(ENGINES)("totals over no rows on %s", (_name, run) => {
  it.effect.each([
    ["max(event)", ""],
    ["min(length(event))", 0],
    ["max(event) = ''", true],
    ["min(event) != 'x'", true],
    ["any(event) = ''", true],
    ["argMax(event, timestamp) = ''", true],
    ["maxIf(event, event = 'q') = ''", true],
    ["max(event) in ('', 'x')", true],
    ["max(event) between '' and 'a'", true],
    ["isNull(max(event))", false],
    ["ifNull(max(event), 'd')", ""],
    ["length(max(event))", 0],
    ["max(length(event)) + 1", 1],
    ["concat(max(event), 'x')", "x"],
    ["if(max(event) = '', 1, 2)", 1],
    ["max(properties.text)", null],
    ["max(properties.text) = ''", false],
    ["isNull(max(properties.text))", true],
  ] as const)("%s is %j, as in ClickHouse 26.12", ([value, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* run(
        `select ${value} from events where event = 'none'`,
        values("text", ["9", "abc"]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});
