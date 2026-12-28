import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { resultType } from "../hawkql/result-types.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [record(1, {}), record(2, {})];
const UPPER = "0193F6D2-7C1E-7000-8000-000000000001";
const ZERO = "00000000-0000-0000-0000-000000000000";
const UNMATCHED =
  "from events a left join events b on a.uuid = b.uuid and b.event = 'missing'";

const answers = (query: string) =>
  Effect.gen(function* readBoth() {
    const lake = yield* runOnStandIn(query, EVENTS);
    const store = yield* runInMemory(query, EVENTS);
    return [lake.rows, store.rows];
  });

const same = (query: string, expected: readonly (readonly unknown[])[]) =>
  Effect.gen(function* () {
    expect(yield* answers(query)).toEqual([expected, expected]);
  });

describe("the UUID of an event a left join didn't find", () => {
  it.effect.each([
    [`select b.uuid ${UNMATCHED}`, [[ZERO], [ZERO]]],
    [`select count() ${UNMATCHED} where b.uuid = '${ZERO}'`, [[2]]],
    [`select count() ${UNMATCHED} where b.uuid != '${ZERO}'`, [[0]]],
    [`select count() ${UNMATCHED} where empty(b.uuid)`, [[2]]],
    [`select count() ${UNMATCHED} where notEmpty(b.uuid)`, [[0]]],
    [`select count() ${UNMATCHED} where notEmpty(a.uuid)`, [[2]]],
    [`select b.distinct_id ${UNMATCHED}`, [[""], [""]]],
  ] as const)("%s", ([query, expected]) => same(query, expected));
});

describe("an event's UUID in capitals", () => {
  it.effect.each([
    [`uuid = '${UPPER}'`, 1],
    [`'${UPPER}' = uuid`, 1],
    [`uuid != '${UPPER}'`, 1],
    [`uuid in ('${UPPER}', '${ZERO}')`, 1],
    [`uuid not in ('${UPPER}')`, 1],
    [`uuid in ['${UPPER}']`, 1],
    [`uuid is not distinct from '${UPPER}'`, 1],
    [`toString(uuid) = '${UPPER}'`, 0],
    [`distinct_id = '${UPPER}'`, 0],
  ] as const)("where %s", ([test, count]) =>
    same(`select count() from events where ${test}`, [[count]]),
  );

  it.effect.each([
    ["uuid", "UUID"],
    ["max(uuid)", "UUID"],
    ["toString(uuid)", "String"],
    ["if(event = 'a', uuid, 'none')", "String"],
    ["distinct_id", "String"],
  ] as const)("shows %s as %s", ([column, type]) =>
    Effect.gen(function* () {
      const { compiled } = yield* runOnStandIn(
        `select ${column} from events`,
        EVENTS,
      );
      expect(compiled.columns.map(({ ty }) => resultType(ty, "UTC"))).toEqual([
        type,
      ]);
    }),
  );
});
