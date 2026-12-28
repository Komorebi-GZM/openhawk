import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";
import { closing } from "./sql-spans.ts";

beforeAll(() => loadParser());

const step = (index: number, who: string, event: string, minute: number) =>
  record(
    index,
    { size: index },
    {
      event,
      distinct_id: who,
      timestamp: `2026-12-15T11:0${minute}:00.000000Z`,
    },
  );

const EVENTS = [
  step(1, "ann", "cart", 3),
  step(2, "bob", "open", 2),
  step(3, "ann", "open", 1),
  step(4, "ann", "pay", 5),
  step(5, "bob", "cart", 6),
  step(6, "ann", "look", 4),
];

const unorderedSubqueries = (sql: string): string => {
  const shuffled =
    "ORDER BY row_number() OVER () % 2, row_number() OVER () DESC";
  let out = sql;
  for (let at = out.lastIndexOf("(SELECT "); at >= 0;) {
    const end = closing(out, at);
    out = `${out.slice(0, at)}(SELECT * FROM ${out.slice(at, end)} ${shuffled})${out.slice(end)}`;
    at = at === 0 ? -1 : out.lastIndexOf("(SELECT ", at - 1);
  }
  return out;
};

const rowsOf = (query: string) =>
  runOnStandIn(query, EVENTS, { transform: unorderedSubqueries }).pipe(
    Effect.map(({ rows }) => rows),
  );

const list = (...items: readonly (string | number)[]) => JSON.stringify(items);

const cases = (
  name: string,
  queries: readonly (readonly [string, readonly (readonly unknown[])[]])[],
) =>
  describe(name, () => {
    it.effect.each(queries)("%s", ([query, expected]) =>
      Effect.gen(function* test() {
        expect(yield* rowsOf(query)).toEqual(expected);
      }),
    );
  });

const PATHS = [
  ["ann", list("open", "cart", "look", "pay")],
  ["bob", list("open", "cart")],
];

cases("groupArray keeps the order of the subquery it reads", [
  [
    "SELECT distinct_id, groupArray(event) FROM (SELECT distinct_id, event FROM events ORDER BY timestamp) GROUP BY distinct_id ORDER BY distinct_id",
    PATHS,
  ],
  [
    "SELECT distinct_id, groupArray(event) FROM (SELECT distinct_id, event FROM events ORDER BY timestamp LIMIT 100) GROUP BY distinct_id ORDER BY distinct_id",
    PATHS,
  ],
  [
    "WITH steps AS (SELECT distinct_id, event FROM events ORDER BY timestamp) SELECT distinct_id, groupArray(event) FROM steps GROUP BY distinct_id ORDER BY distinct_id",
    PATHS,
  ],
  [
    "SELECT distinct_id, groupArray(event) FROM (SELECT distinct_id, event FROM (SELECT distinct_id, event, timestamp FROM events ORDER BY timestamp) WHERE event != 'none') GROUP BY distinct_id ORDER BY distinct_id",
    PATHS,
  ],
  [
    "SELECT groupArray(2)(event), groupArrayIf(event, distinct_id = 'bob'), arrayStringConcat(groupArray(event), '>'), groupArray(event)[1] FROM (SELECT * FROM events ORDER BY timestamp DESC)",
    [
      [
        list("cart", "pay"),
        list("cart", "open"),
        "cart>pay>look>cart>open>open",
        "cart",
      ],
    ],
  ],
  [
    "SELECT groupArray(event) FROM (SELECT event, count() FROM events GROUP BY event ORDER BY count() DESC, event)",
    [[list("cart", "open", "look", "pay")]],
  ],
  [
    "SELECT groupArray(event) FROM (SELECT event FROM events ORDER BY timestamp DESC LIMIT 1 BY distinct_id)",
    [[list("cart", "pay")]],
  ],
]);

cases("a JOIN keeps the order of its left side", [
  [
    "SELECT a.event, b.n FROM (SELECT event, distinct_id FROM events ORDER BY timestamp DESC) AS a JOIN (SELECT distinct_id, count() AS n FROM events GROUP BY distinct_id) AS b ON a.distinct_id = b.distinct_id LIMIT 3",
    [
      ["cart", 2],
      ["pay", 4],
      ["look", 4],
    ],
  ],
  [
    "SELECT b.n, groupArray(a.event) FROM (SELECT event, distinct_id FROM events ORDER BY timestamp LIMIT 100) AS a JOIN (SELECT distinct_id, count() AS n FROM events GROUP BY distinct_id) AS b ON a.distinct_id = b.distinct_id GROUP BY b.n ORDER BY b.n",
    [
      [2, list("open", "cart")],
      [4, list("open", "cart", "look", "pay")],
    ],
  ],
]);

cases("arrays collected together stay lined up when the sort ties", [
  [
    "SELECT arrayStringConcat(groupArray(event), ',') = arrayStringConcat(groupArray(same), ',') FROM (SELECT event, concat(event, '') AS same, event != 'none' AS tie FROM events ORDER BY tie)",
    [[true]],
  ],
]);

const NEWEST = [["cart"], ["pay"], ["look"]];

cases("a window function keeps the order of the subquery it reads", [
  [
    "SELECT event, count() OVER () FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 2",
    [
      ["cart", 6],
      ["pay", 6],
    ],
  ],
  [
    "SELECT distinct_id, event, count() OVER () FROM (SELECT event, distinct_id FROM events ORDER BY timestamp DESC) LIMIT 1 BY distinct_id",
    [
      ["bob", "cart", 6],
      ["ann", "pay", 6],
    ],
  ],
  [
    "SELECT distinct_id, event, count() OVER (PARTITION BY distinct_id) FROM (SELECT event, distinct_id FROM events ORDER BY timestamp DESC) LIMIT 1 BY distinct_id",
    [
      ["bob", "cart", 2],
      ["ann", "pay", 4],
    ],
  ],
  [
    "SELECT distinct_id, event, row_number() OVER (ORDER BY timestamp) AS n FROM (SELECT event, distinct_id, timestamp FROM events ORDER BY timestamp DESC) LIMIT 1 BY distinct_id",
    [
      ["ann", "open", 1],
      ["bob", "open", 2],
    ],
  ],
  [
    "SELECT distinct_id, event, row_number() OVER (PARTITION BY distinct_id ORDER BY timestamp) AS n FROM (SELECT event, distinct_id, timestamp FROM events ORDER BY timestamp DESC) LIMIT 1 BY distinct_id",
    [
      ["ann", "open", 1],
      ["bob", "open", 1],
    ],
  ],
  [
    "SELECT row_number() OVER () AS place, event FROM (SELECT event, count() AS c FROM events GROUP BY event ORDER BY c DESC, event) LIMIT 3",
    [
      [1, "cart"],
      [2, "open"],
      [3, "look"],
    ],
  ],
  [
    "SELECT event, lagInFrame(event) OVER () AS before, sum(1) OVER (ROWS UNBOUNDED PRECEDING) AS n FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 3",
    [
      ["cart", "", 1],
      ["pay", "cart", 2],
      ["look", "pay", 3],
    ],
  ],
]);

cases("a query with no ORDER BY keeps the order of the subquery it reads", [
  [
    "SELECT * FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 3",
    NEWEST,
  ],
  [
    "SELECT * FROM (SELECT event FROM events ORDER BY timestamp DESC LIMIT 3)",
    NEWEST,
  ],
  [
    "WITH newest AS (SELECT event FROM events ORDER BY timestamp DESC) SELECT * FROM newest LIMIT 3",
    NEWEST,
  ],
  [
    "SELECT * FROM (SELECT * FROM (SELECT event FROM events ORDER BY timestamp DESC)) LIMIT 3",
    NEWEST,
  ],
  [
    "WITH a AS (SELECT event, timestamp FROM events ORDER BY timestamp DESC), b AS (SELECT event FROM a) SELECT event FROM b LIMIT 3",
    NEWEST,
  ],
  [
    "SELECT upper(event) AS loud FROM (SELECT event FROM events ORDER BY timestamp) WHERE event != 'open' LIMIT 2 OFFSET 1",
    [["LOOK"], ["PAY"]],
  ],
  [
    "SELECT * FROM (SELECT event FROM events ORDER BY timestamp DESC LIMIT 1 BY distinct_id)",
    [["cart"], ["pay"]],
  ],
  [
    "SELECT * FROM (SELECT event, count() AS c FROM events GROUP BY event ORDER BY c DESC, event) LIMIT 2",
    [
      ["cart", 2],
      ["open", 2],
    ],
  ],
  [
    "SELECT DISTINCT event FROM (SELECT event FROM events ORDER BY event DESC) LIMIT 2",
    [["pay"], ["open"]],
  ],
  [
    "SELECT (SELECT event FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 1)",
    [["cart"]],
  ],
]);

cases("LIMIT … BY keeps the first rows of the subquery it reads", [
  [
    "SELECT * FROM (SELECT distinct_id, event FROM events ORDER BY timestamp DESC) LIMIT 1 BY distinct_id",
    [
      ["bob", "cart"],
      ["ann", "pay"],
    ],
  ],
  [
    "SELECT * FROM (SELECT distinct_id, event FROM events ORDER BY timestamp DESC LIMIT 100) LIMIT 1 OFFSET 1 BY distinct_id",
    [
      ["ann", "look"],
      ["bob", "open"],
    ],
  ],
]);

cases("queries that never needed the subquery's order still answer", [
  [
    "SELECT event FROM (SELECT event, timestamp FROM events ORDER BY timestamp DESC) ORDER BY timestamp LIMIT 2",
    [["open"], ["open"]],
  ],
  [
    "SELECT count(), uniq(event), min(event), max(event), argMax(event, timestamp), quantile(0.5)(n) FROM (SELECT event, timestamp, toInt(properties.size) AS n FROM events ORDER BY timestamp)",
    [[6, 4, "cart", "pay", "cart", 3.5]],
  ],
  [
    "SELECT arraySort(groupUniqArray(event)), arraySort(groupArray(distinct_id)), has(groupArray(event), 'pay'), length(groupArray(event)) FROM (SELECT * FROM events ORDER BY timestamp)",
    [
      [
        list("cart", "look", "open", "pay"),
        list("ann", "ann", "ann", "ann", "bob", "bob"),
        true,
        6,
      ],
    ],
  ],
  [
    "SELECT count() FROM events WHERE event IN (SELECT event FROM events ORDER BY timestamp DESC LIMIT 2)",
    [[3]],
  ],
  [
    "SELECT count() FROM events WHERE event IN (SELECT event FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 2)",
    [[3]],
  ],
  [
    "SELECT event FROM (SELECT distinct_id, event, timestamp FROM events ORDER BY timestamp DESC) ORDER BY timestamp LIMIT 1 BY distinct_id",
    [["open"], ["open"]],
  ],
  [
    "SELECT event, row_number() OVER (ORDER BY timestamp) AS n FROM (SELECT event, timestamp FROM events ORDER BY timestamp DESC) ORDER BY n LIMIT 2",
    [
      ["open", 1],
      ["open", 2],
    ],
  ],
  [
    "SELECT arraySort(groupArray(a.event)) FROM (SELECT event, distinct_id FROM events ORDER BY timestamp) AS a JOIN (SELECT distinct_id FROM events WHERE event = 'look') AS b ON a.distinct_id = b.distinct_id",
    [[list("cart", "look", "open", "pay")]],
  ],
]);

const recent = (limit: string) =>
  `(SELECT event, timestamp FROM events ORDER BY timestamp DESC${limit}) WHERE event != 'cart'`;

cases(
  "a filtered query keeps an order it doesn't return",
  ["", " LIMIT 1000", " LIMIT 10000"].flatMap((limit) => [
    [`SELECT event FROM ${recent(limit)} LIMIT 2`, [["pay"], ["look"]]],
    [`SELECT (SELECT event FROM ${recent(limit)} LIMIT 1)`, [["pay"]]],
    [
      `SELECT event FROM events WHERE event IN (SELECT event FROM ${recent(limit)} LIMIT 1)`,
      [["pay"]],
    ],
  ]),
);

cases("an outer query keeps a sort key it doesn't return", [
  [`SELECT event FROM ${recent(" LIMIT 10 OFFSET 2")} LIMIT 1`, [["look"]]],
  [
    "SELECT event FROM (SELECT event, timestamp, distinct_id FROM events ORDER BY timestamp DESC LIMIT 2 BY distinct_id LIMIT 10) WHERE event != 'cart' LIMIT 3",
    [["pay"], ["look"], ["open"]],
  ],
  [
    `SELECT event FROM (SELECT event FROM ${recent(" LIMIT 1000")}) WHERE event != 'pay' LIMIT 1`,
    [["look"]],
  ],
  [
    "SELECT event FROM (SELECT event, toMinute(timestamp) AS e FROM events ORDER BY e DESC LIMIT 4) ORDER BY e LIMIT 2",
    [["cart"], ["look"]],
  ],
]);

const PEOPLE =
  "(SELECT distinct_id AS who, uniq(event) AS kinds, max(toMinute(timestamp)) AS latest FROM events GROUP BY who ORDER BY kinds DESC LIMIT 10)";

cases("an outer order can go on after its subquery's sort key", [
  [
    `SELECT who, kinds, latest FROM ${PEOPLE} ORDER BY kinds DESC, latest LIMIT 2`,
    [
      ["ann", 4, 5],
      ["bob", 2, 6],
    ],
  ],
  [`SELECT who FROM ${PEOPLE} ORDER BY kinds DESC, latest LIMIT 1`, [["ann"]]],
  [
    "SELECT event FROM (SELECT event, uniq(distinct_id) AS people, count() AS total FROM events GROUP BY event ORDER BY uniq(distinct_id) DESC LIMIT 10) ORDER BY people DESC, total, event DESC LIMIT 3",
    [["open"], ["cart"], ["pay"]],
  ],
  [
    `SELECT who FROM (SELECT who, kinds, latest FROM ${PEOPLE} ORDER BY kinds DESC, latest LIMIT 9) ORDER BY kinds DESC, latest DESC LIMIT 2`,
    [["ann"], ["bob"]],
  ],
  [
    `SELECT kinds, max(latest) AS last FROM ${PEOPLE} GROUP BY kinds ORDER BY kinds DESC, last LIMIT 2`,
    [
      [4, 5],
      [2, 6],
    ],
  ],
  [
    `SELECT DISTINCT kinds, latest FROM ${PEOPLE} ORDER BY kinds DESC, latest LIMIT 2`,
    [
      [4, 5],
      [2, 6],
    ],
  ],
  [
    "SELECT event FROM (SELECT event, uniq(distinct_id) AS people FROM events GROUP BY event ORDER BY people DESC LIMIT 10) ORDER BY people DESC, event DESC LIMIT 3",
    [["open"], ["cart"], ["pay"]],
  ],
]);

const PER_EVENT =
  "(SELECT event, people, latest FROM (SELECT event, uniq(distinct_id) AS people, max(toMinute(timestamp)) AS latest FROM events GROUP BY event ORDER BY people DESC LIMIT 10) WHERE latest > 0)";

cases("the best rows for each value of a subquery's sort key", [
  [
    `SELECT event, people FROM ${PER_EVENT} ORDER BY people DESC, latest DESC LIMIT 1 BY people LIMIT 9`,
    [
      ["cart", 2],
      ["pay", 1],
    ],
  ],
  [
    `SELECT event, row_number() OVER (PARTITION BY people ORDER BY latest DESC) AS place FROM ${PER_EVENT} ORDER BY event LIMIT 9`,
    [
      ["cart", 1],
      ["look", 2],
      ["open", 2],
      ["pay", 1],
    ],
  ],
  [
    `SELECT people, event, max(latest) AS last FROM ${PER_EVENT} GROUP BY people, event ORDER BY last, event LIMIT 1 BY people LIMIT 9`,
    [
      [2, "open", 2],
      [1, "look", 4],
    ],
  ],
]);
