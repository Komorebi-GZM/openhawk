import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { sqlOf } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";

beforeAll(() => loadParser());

const VISITS = [
  ["ann", "view"],
  ["ann", "view"],
  ["ann", "view"],
  ["ann", "view"],
  ["ann", "signup"],
  ["bob", "click"],
  ["cat", "view"],
  ["cat", "view"],
  ["cat", "signup"],
  ["dan", "signup"],
] as const;

const EVENTS = VISITS.map(([who, event], index) =>
  record(index + 1, {}, { event, distinct_id: who }),
);

const RATES =
  "SELECT distinct_id AS who, countIf(event = 'signup') / countIf(event = 'view') AS rate FROM events GROUP BY who";
const FINITE = `SELECT who, rate FROM (${RATES}) WHERE who != 'dan'`;
const NONE = `SELECT who, rate FROM (${RATES}) WHERE who = 'bob'`;

const shown = (value: unknown) =>
  typeof value === "number" && !Number.isFinite(value) ? null : value;

const cases = (
  name: string,
  queries: readonly (readonly [string, readonly (readonly unknown[])[]])[],
) =>
  describe(name, () => {
    it.effect.each(queries)("%s", ([query, expected]) =>
      Effect.gen(function* test() {
        const { rows } = yield* runInMemory(query, EVENTS);
        expect(rows.map((row) => row.map((value) => shown(value)))).toEqual(
          expected,
        );
      }),
    );
  });

const LOWEST = [
  ["ann", 0.25],
  ["cat", 0.5],
  ["bob", null],
];
const HIGHEST = [
  ["cat", 0.5],
  ["ann", 0.25],
  ["bob", null],
];

cases("0/0 sorts last, as in ClickHouse 27.1", [
  [`${RATES} ORDER BY rate LIMIT 3`, [...LOWEST.slice(0, 2), ["dan", null]]],
  [
    `${RATES} ORDER BY rate DESC`,
    [["dan", null], ...HIGHEST.slice(0, 2), ["bob", null]],
  ],
  [`${FINITE} ORDER BY rate`, LOWEST],
  [`${FINITE} ORDER BY rate DESC`, HIGHEST],
  [`${FINITE} ORDER BY rate LIMIT 20000`, LOWEST],
  [`${FINITE} ORDER BY rate DESC LIMIT 20000`, HIGHEST],
  [`SELECT DISTINCT who, rate FROM (${FINITE}) ORDER BY rate DESC`, HIGHEST],
  [`${FINITE} ORDER BY rate DESC LIMIT 1 BY who`, HIGHEST],
  [
    `SELECT who, rank() OVER (ORDER BY rate) AS up, rank() OVER (ORDER BY rate DESC) AS down FROM (${FINITE}) ORDER BY who`,
    [
      ["ann", 1, 2],
      ["bob", 3, 3],
      ["cat", 2, 1],
    ],
  ],
]);

cases("0/0 sorts last through a sorted subquery", [
  [`SELECT * FROM (${FINITE} ORDER BY rate) LIMIT 5`, LOWEST],
  [`SELECT * FROM (${FINITE} ORDER BY rate DESC) LIMIT 5`, HIGHEST],
  [
    `SELECT groupArray(who) FROM (${FINITE} ORDER BY rate DESC)`,
    [[JSON.stringify(["cat", "ann", "bob"])]],
  ],
  [
    `SELECT DISTINCT rate FROM (${FINITE} ORDER BY rate DESC) LIMIT 2`,
    [[0.5], [0.25]],
  ],
  [
    `SELECT who, count() OVER () FROM (${FINITE} ORDER BY rate DESC) LIMIT 5`,
    [
      ["cat", 3],
      ["ann", 3],
      ["bob", 3],
    ],
  ],
  [
    `SELECT * FROM (${FINITE} ORDER BY rate DESC) LIMIT 1 BY rate > 0.3`,
    [
      ["cat", 0.5],
      ["ann", 0.25],
    ],
  ],
]);

cases("aggregates skip 0/0", [
  [
    `SELECT min(rate), max(rate), median(rate), quantile(0.75)(rate) FROM (${FINITE})`,
    [[0.25, 0.5, 0.375, 0.4375]],
  ],
  [
    `SELECT minIf(rate, who != 'ann'), maxIf(rate, who != 'cat'), medianIf(rate, who != 'none') FROM (${FINITE})`,
    [[0.5, 0.25, 0.375]],
  ],
  [
    `SELECT argMin(who, rate), argMax(who, rate) FROM (${FINITE})`,
    [["ann", "cat"]],
  ],
  [
    `SELECT who, min(rate) OVER () AS low, max(rate) OVER () AS high FROM (${FINITE}) ORDER BY who`,
    [
      ["ann", 0.25, 0.5],
      ["bob", 0.25, 0.5],
      ["cat", 0.25, 0.5],
    ],
  ],
  [
    `SELECT min(rate), max(rate), median(rate), quantile(0.75)(rate), argMin(who, rate) FROM (${NONE})`,
    [[null, null, null, null, "bob"]],
  ],
  [`SELECT min(rate), max(rate) FROM (${NONE}) WHERE who = 'none'`, [[0, 0]]],
  [
    `SELECT min(rate) OVER () AS low, max(rate) OVER () AS high FROM (${NONE})`,
    [[null, null]],
  ],
  [
    `SELECT sum(rate), avg(rate), count(rate) FROM (${FINITE})`,
    [[null, null, 3]],
  ],
]);

describe("a value that can't be 0/0", () => {
  it("prints as before", () => {
    expect(
      sqlOf(
        "SELECT min(n), median(n), argMin(event, n) FROM (SELECT event, toFloat(properties.n) / 2 AS n FROM events) ORDER BY 1",
      ),
    ).not.toContain("isnan");
  });
});

const UNION = `SELECT who, rate FROM (${FINITE}) UNION ALL SELECT 'eve' AS who, 4 / (1 + 1) AS rate`;

cases("a UNION ALL sorts by a division", [
  [
    `(${UNION}) ORDER BY rate`,
    [...LOWEST.slice(0, 2), ["eve", 2], ["bob", null]],
  ],
  [
    `(${UNION}) ORDER BY rate DESC LIMIT 2`,
    [
      ["eve", 2],
      ["cat", 0.5],
    ],
  ],
  [
    `SELECT groupArray(who) FROM ((${UNION}) ORDER BY rate DESC)`,
    [[JSON.stringify(["eve", "cat", "ann", "bob"])]],
  ],
  [`SELECT who FROM ((${UNION}) ORDER BY rate DESC) LIMIT 1`, [["eve"]]],
]);

cases("any() and anyIf() keep 0/0", [
  [
    `SELECT isNull(any(rate)), isNull(anyIf(rate, who = 'bob')) FROM (${NONE})`,
    [[false, false]],
  ],
]);
