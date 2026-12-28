import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { sqlOf } from "../hawkql/compile/testing.ts";
import { R2_SQL } from "../hawkql/engines/r2-sql.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";
import { refuseSharedNames } from "./shared-names.ts";

beforeAll(() => loadParser());

const EVENTS = [record(1, {}), record(2, {}), record(3, {})];
const AT = "2026-12-15T11:00:00.000000000Z";
const LONG = "(select length(event) as n, 2 as two from events)";

const answers = (query: string) =>
  Effect.gen(function* readBoth() {
    const lake = yield* runOnStandIn(query, EVENTS);
    const store = yield* runInMemory(query, EVENTS);
    return [lake.rows, store.rows];
  });

const prints = (levels: number) => {
  let count = 0;
  let key = "1";
  for (let level = 0; level < levels; level += 1) {
    key = `(select count() from events group by ${key} limit 1)`;
  }
  sqlOf(`select count() from events group by ${key}`, {
    engine: {
      ...R2_SQL,
      replace: () => {
        count += 1;
        return null;
      },
    },
  });
  return count;
};

const casts = (count: number) =>
  Array.from({ length: count }, (_item, index) =>
    Array.from(index.toString(2), (digit) =>
      digit === "1" ? "::int" : "::float",
    ).join(""),
  ).map((chain) => `count(distinct length(event)${chain})`);

describe("columns that R2 SQL would give one name", () => {
  it("refuses more of them than a report needs", () => {
    expect(() => sqlOf(`select ${casts(20).join()} from events`)).not.toThrow();
    expect(() => sqlOf(`select ${casts(200).join()} from events`)).toThrow(
      "expands to too much SQL",
    );
  });

  it.effect.each([
    [
      "select max(timestamp), max(toDate(timestamp)) from events",
      [[AT, "2026-12-15"]],
    ],
    [
      "select max(toDate(timestamp)), max(timestamp), max(toString(toDate(timestamp))) from events",
      [["2026-12-15", AT, "2026-12-15"]],
    ],
    ["select uniq(timestamp), uniq(toDate(timestamp)) from events", [[1, 1]]],
    [
      "select max(length(event)), max(toFloat(length(event))) from events",
      [[7, 7]],
    ],
    [
      "select max(toFloat(length(event))), max(length(event)) from events",
      [[7, 7]],
    ],
    [
      "select sum(length(event)), sum(toFloat(length(event))) from events",
      [[21, 21]],
    ],
    [
      "select uniq(toStartOfDay(timestamp)), uniq(toDate(toStartOfDay(timestamp))) from events",
      [[1, 1]],
    ],
    [
      "select count() over (partition by length(event)), count() over (partition by toFloat(length(event))) from events limit 1",
      [[3, 3]],
    ],
    [`select sum(n), sum(toFloat(n)) from ${LONG}`, [[21, 21]]],
    [`select sum((n + 1) * two), sum(n + 1 * two) from ${LONG}`, [[48, 27]]],
    [
      `select max(n) as top from ${LONG} having max(toFloat(n)) > 6 order by min(toString(n)), min(n)`,
      [[7]],
    ],
    [
      "select distinct_id, max(timestamp) over (), max(toDate(timestamp)) over () from events order by distinct_id limit 1",
      [["d1", AT, "2026-12-15"]],
    ],
    [
      "select distinct_id, count() over (partition by timestamp), count() over (partition by toDate(timestamp)) from events order by distinct_id limit 1",
      [["d1", 3, 3]],
    ],
    [
      `select toFloat(n), toString(n), count() from ${LONG} group by toFloat(n), toString(n) order by toString(n)`,
      [[7, "7", 3]],
    ],
    [`select distinct toFloat(n), toString(n) from ${LONG}`, [[7, "7"]]],
    [
      "select a, b from (select max(timestamp) as a, max(toDate(timestamp)) as b, 1 as one from events) where one = 2",
      [],
    ],
  ] as const)("%s", ([query, rows]) =>
    Effect.gen(function* () {
      expect(yield* answers(query)).toEqual([rows, rows]);
    }),
  );

  it("are the only ones printed differently", () => {
    expect(
      sqlOf("select max(timestamp), min(toDate(timestamp)) from events"),
    ).not.toContain("coalesce(CAST(");
    expect(
      sqlOf("select max(timestamp), max(toDate(timestamp)) from events"),
    ).toContain(
      'max("t1"."timestamp") AS "c0", max(coalesce(CAST("t1"."timestamp" AS DATE), NULL)) AS "c1"',
    );
  });

  it("take a part's text once, however deep the keys are nested", () => {
    expect(prints(8)).toBeLessThan(prints(4) * 4);
  });

  it.each([
    'SELECT max("a") AS "x", max(CAST("a" AS DATE)) AS "y" FROM "t"',
    'SELECT 1 FROM (SELECT count(DISTINCT "a"), count(DISTINCT CAST("a" AS DATE)) FROM "t") AS "q"',
    'SELECT CAST("a" AS DATE) AS "x", CAST("a" AS VARCHAR) AS "y" FROM "t" GROUP BY 1, 2 LIMIT 5',
    'SELECT sum((("a" + 1) * 2)), sum(("a" + (1 * 2))) FROM "t"',
  ])("are refused by the stand-in: %s", (sql) => {
    expect(() => {
      refuseSharedNames(sql);
    }).toThrow("duplicate unqualified field name");
  });

  it.each([
    'SELECT max("a") AS "x", (max("a") + 1) AS "y", min(CAST("a" AS DATE)) AS "z" FROM "t"',
    'SELECT max("a") FROM "t" UNION ALL SELECT max(CAST("a" AS DATE)) FROM "t"',
    `SELECT max("a"), count(CASE WHEN "b" = 'max(CAST("a" AS DATE))' THEN 1 END) FROM "t"`,
  ])("aren't refused when they differ: %s", (sql) => {
    expect(() => {
      refuseSharedNames(sql);
    }).not.toThrow();
  });
});
