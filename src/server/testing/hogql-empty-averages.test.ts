import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { sqlOf } from "../hawkql/compile/testing.ts";
import { resultType } from "../hawkql/result-types.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [record(1, {}), record(2, {})];

const shown = (value: unknown) =>
  typeof value === "number" && !Number.isFinite(value) ? null : value;

const answer = (query: string) =>
  Effect.map(runInMemory(query, EVENTS), ({ rows }) =>
    rows.map((row) => row.map((cell) => shown(cell))),
  );

const NONE = "avgIf(1, event = 'missing')";

describe("an average or median of nothing is NaN, as in ClickHouse", () => {
  it.effect.each([
    [`select count(a) from (select ${NONE} as a from events)`, [[1]]],
    [
      "select count(a) from (select avg(1) as a from events where false)",
      [[1]],
    ],
    [
      "select count(a) from (select median(1) as a from events where false)",
      [[1]],
    ],
    [
      "select count(a) from (select quantile(0.9)(1) as a from events where false)",
      [[1]],
    ],
    [
      "select count(a) from (select avg(toFloat(properties.brand)) as a from events)",
      [[0]],
    ],
    [
      `select isNull(${NONE}), ifNull(${NONE}, 99) from events`,
      [[false, null]],
    ],
    [
      `select ifNull(avgIf(toFloat(properties.brand), event = 'missing'), 0) from events`,
      [[0]],
    ],
    [
      `select if(countIf(event = 'missing') = 0, 0, ${NONE}), if(countIf(event != 'missing') = 0, 0, avgIf(5, event != 'missing')) from events`,
      [[0, 5]],
    ],
    [`select ${NONE}, ${NONE} + 1 from events`, [[null, null]]],
    [`select count() from events having ${NONE} > 0`, []],
    [`select count() from events having ${NONE} < 0`, []],
    [
      "select count() from (select distinct_id, avgIf(1, distinct_id = 'd1') as a from events group by distinct_id) where a > 0",
      [[1]],
    ],
    [
      `select count() from (select ${NONE} as a from events) where a in (select ${NONE} from events)`,
      [[1]],
    ],
    [
      `select count() from (select ${NONE} as a from events) where a in (select toFloat(properties.brand) from events)`,
      [[0]],
    ],
    [
      "select distinct_id, avgIf(1, distinct_id = 'd1') as a from events group by distinct_id order by a, distinct_id",
      [
        ["d1", 1],
        ["d2", null],
      ],
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* () {
      expect(yield* answer(query)).toEqual(expected);
    }),
  );

  it.effect.each([
    "avg(length(event))",
    "median(length(event))",
    "quantile(0.9)(length(event))",
  ])("%s counts as 0 for a row a left join didn't find", (average) =>
    Effect.gen(function* () {
      const totals = "select sum(y.a), count(y.a), sum(ifNull(y.a, 9))";
      const joined = "y on e.distinct_id = y.distinct_id";
      const grouped = `select distinct_id, ${average} as a from events where distinct_id != 'd1' group by distinct_id`;
      for (const query of [
        `with y as (${grouped}) ${totals} from events e left join ${joined}`,
        `${totals} from events e left join (${grouped}) ${joined}`,
        `${totals} from events e left join (${grouped}) ${joined} having sum(y.a) > 1`,
        `${totals} from events e left join (select * from (${grouped})) ${joined}`,
        `${totals} from events e left join (${grouped} union all ${grouped} having count() > 9) ${joined}`,
      ]) {
        expect(yield* answer(query), query).toEqual([[7, 2, 7]]);
      }
    }),
  );

  it.effect.each([
    "a::int",
    "cast(a as Integer)",
    "round(a)::int",
    "(a / 60)::int",
    "toInt(a)",
    "toDateTime(a)",
    "a::boolean",
  ])("%s is null for the group without rows, and keeps the others", (value) =>
    Effect.gen(function* () {
      for (const average of ["avgIf", "medianIf"]) {
        const total = `${average}(3600, distinct_id = 'd1')`;
        const [first, second] = yield* answer(
          `select distinct_id, ${value} from (select distinct_id, ${total} as a from events group by distinct_id) order by distinct_id`,
        );
        expect(first?.[1]).not.toBeNull();
        expect(second).toEqual(["d2", null]);
      }
      expect(
        yield* answer(
          `select avg(1)::int, toDateTime(avg(1)) from events where false`,
        ),
      ).toEqual([[null, null]]);
    }),
  );

  it.effect("is null in the answer, on both engines", () =>
    Effect.gen(function* () {
      const query = `select ${NONE}, median(1) from events where false`;
      const { rows, compiled } = yield* runOnStandIn(query, EVENTS);
      expect(rows).toEqual([[null, null]]);
      expect(yield* answer(query)).toEqual([[null, null]]);
      expect(compiled.columns.map(({ ty }) => resultType(ty, "UTC"))).toEqual([
        "Float64",
        "Float64",
      ]);
      expect(sqlOf(query)).not.toContain("NaN");
    }),
  );
});
