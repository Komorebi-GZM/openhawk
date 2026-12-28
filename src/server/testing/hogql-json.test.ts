import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

describe("the JSONExtract functions read each other's types", () => {
  it.effect.each([
    [4.7, 4, "4.7", 0],
    [-2.5, -2, "-2.5", 0],
    [4, 4, "4", 1],
    [0, 0, "0", 0],
    [1, 1, "1", 1],
    [1e20, 0, "100000000000000000000", 0],
    ["4.5", 4, "4.5", 0],
    ["1e3", 1000, "1e3", 0],
    ["1", 1, "1", 0],
    ["true", 0, "true", 0],
    ["", 0, "", 0],
    [true, 0, "true", 1],
    [false, 0, "false", 0],
    [null, 0, "", 0],
    [undefined, 0, "", 0],
    [[1, 2], 0, "[1,2]", 0],
    [{ plan: "pro" }, 0, '{"plan":"pro"}', 0],
  ] as const)("%j is %s, %j and %s", ([size, integer, text, flag]) =>
    Effect.gen(function* () {
      const query =
        "select JSONExtractInt(properties, 'size'), JSONExtractString(properties, 'size'), if(JSONExtractBool(properties, 'size'), 1, 0) from events";
      const records = values("size", [size]);
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(query, records);
        expect(rows).toEqual([[integer, text, flag]]);
      }
    }),
  );
});
