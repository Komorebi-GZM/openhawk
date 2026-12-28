import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [record(1, { x: 0 })];
const NUMBER = "toFloat(properties.x)";

const answers = (query: string) =>
  Effect.gen(function* readBoth() {
    const lake = yield* runOnStandIn(query, EVENTS);
    const store = yield* runInMemory(query, EVENTS);
    return [lake.rows, store.rows];
  });

describe("0 and -0 in a subquery's list", () => {
  it.effect.each([
    [`${NUMBER} in (select -${NUMBER} from events)`, 1],
    [`-${NUMBER} in (select ${NUMBER} from events)`, 1],
    [`${NUMBER} not in (select -${NUMBER} from events)`, 0],
    [`${NUMBER} in (select toFloat(properties.y) from events)`, 0],
  ] as const)("%s", ([test, count]) =>
    Effect.gen(function* () {
      expect(
        yield* answers(`select count() from events where ${test}`),
      ).toEqual([[[count]], [[count]]]);
    }),
  );
});
