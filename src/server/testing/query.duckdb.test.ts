import { Option } from "effect";
import { describe, vi } from "vitest";

import type * as StandIn from "./query-stand-in.ts";

vi.mock("./query-stand-in.ts", async (original) => {
  const standIn = await original<typeof StandIn>();
  const { duckDbLake, runOnDuckDb } =
    await import("../../../tests/iceberg-lake/duckdb-lake.ts");
  const { runInMemory } = await import("./duckdb-memory.ts");
  return {
    ...standIn,
    runOnStandIn: Option.isSome(duckDbLake)
      ? runOnDuckDb(standIn.STAND_IN_PROJECT)
      : runInMemory,
  };
});

const suites = import.meta.glob([
  "./hogql-*.test.ts",
  "./bookshop-*.test.ts",
  "!./bookshop-rollups.test.ts",
  "./null-*.test.ts",
  "./posthog-corpus.test.ts",
  "./query-time-range.test.ts",
  "./reference-ranges.test.ts",
  "./regex.test.ts",
  "./sessions.test.ts",
]);

describe("query tests on DuckDB", async () => {
  await Promise.all(Object.values(suites).map((load) => load()));
});
