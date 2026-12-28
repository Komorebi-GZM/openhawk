import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [record(1, { x: 2 }), record(2, { x: 3 })];
const BEFORE =
  "over (order by distinct_id rows between 1 preceding and 1 preceding)";

const answers = (query: string) =>
  Effect.gen(function* readBoth() {
    const lake = yield* runOnStandIn(query, EVENTS);
    const store = yield* runInMemory(query, EVENTS);
    return [lake.rows, store.rows];
  });

describe("a window without rows", () => {
  it.effect.each([
    ["sum(1)", [0, 1]],
    ["sum(1.5)", [0, 1.5]],
    ["count()", [0, 1]],
    ["sum(toFloat(properties.x))", [null, 2]],
    ["min(1)", [0, 1]],
    ["avg(1)", [null, 1]],
  ] as const)("%s", ([total, expected]) =>
    Effect.gen(function* () {
      const rows = expected.map((value) => [value]);
      expect(
        yield* answers(
          `select ${total} ${BEFORE} from events order by distinct_id`,
        ),
      ).toEqual([rows, rows]);
    }),
  );
});
