import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

// posthog-foss e7c70865 normalize-process-person-flag-step.ts:9
const PERSON_ONLY = [
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$groupidentify",
];

describe.each([
  { engine: "SQLite", run: runOnStandIn },
  { engine: "DuckDB", run: runInMemory },
])("the person setting on $engine", ({ run }) => {
  it.effect.each([
    ["true", { $process_person_profile: true }, true],
    ["false", { $process_person_profile: false }, false],
    ["the text true", { $process_person_profile: "true" }, true],
    ["the text false", { $process_person_profile: "false" }, true],
    ["0", { $process_person_profile: 0 }, true],
    ["null", { $process_person_profile: null }, true],
    ["missing", {}, true],
  ] as const)("%s", ([, flag, processed]) =>
    Effect.gen(function* () {
      const properties = { ...flag, $groups: { organization: "acme" } };
      const { rows } = yield* run(
        "select event, $group_0 from events order by uuid",
        ["$pageview", ...PERSON_ONLY].map((event, index) =>
          record(index + 1, properties, { event }),
        ),
      );
      expect(rows).toEqual(
        processed
          ? ["$pageview", ...PERSON_ONLY].map((event) => [event, "acme"])
          : [["$pageview", ""]],
      );
    }),
  );
});

describe("JSONExtractBool gives ClickHouse 26.9's answers", () => {
  it.effect.each([
    [true, true],
    [false, false],
    ["true", false],
    ["false", false],
    [null, false],
    [undefined, false],
  ] as const)("%j is %s", ([flag, expected]) =>
    Effect.gen(function* () {
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          "select JSONExtractBool(properties, 'flag') from events",
          [record(1, { flag })],
        );
        expect(rows).toEqual([[expected]]);
      }
    }),
  );
});
