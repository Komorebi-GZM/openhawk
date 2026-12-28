import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const RECORDS = [
  record(1, { place: 3 }, { event: "pear", distinct_id: "ann" }),
  record(2, { place: 1 }, { event: "fig", distinct_id: "bob" }),
  record(3, { place: 4 }, { event: "apple", distinct_id: "ann" }),
  record(4, { place: 2 }, { event: "fig", distinct_id: "cat" }),
];

const FRUIT =
  "(SELECT toInt(properties.place) AS place, event AS name, distinct_id AS who FROM events)";

describe("ORDER BY a subquery column that isn't selected", () => {
  it.effect.each([
    [
      `SELECT name FROM ${FRUIT} ORDER BY place`,
      [["fig"], ["fig"], ["pear"], ["apple"]],
    ],
    [
      `SELECT name, who FROM ${FRUIT} ORDER BY place DESC LIMIT 2 OFFSET 1`,
      [
        ["pear", "ann"],
        ["fig", "cat"],
      ],
    ],
    [
      `SELECT name FROM ${FRUIT} ORDER BY place % 2, name`,
      [["apple"], ["fig"], ["fig"], ["pear"]],
    ],
    [
      `SELECT upper(name) AS place FROM ${FRUIT} AS f ORDER BY f.place`,
      [["FIG"], ["FIG"], ["PEAR"], ["APPLE"]],
    ],
    [
      `SELECT count(), who FROM ${FRUIT} GROUP BY name, who ORDER BY name, who`,
      [
        [1, "ann"],
        [1, "bob"],
        [1, "cat"],
        [1, "ann"],
      ],
    ],
    [
      `SELECT count() FROM ${FRUIT} GROUP BY place, name ORDER BY place, count()`,
      [[1], [1], [1], [1]],
    ],
    [
      `WITH fruit AS ${FRUIT} SELECT name FROM fruit ORDER BY place DESC`,
      [["apple"], ["pear"], ["fig"], ["fig"]],
    ],
    [
      `WITH fruit AS ${FRUIT} SELECT a.name, b.who FROM fruit AS a JOIN fruit AS b ON a.place = b.place ORDER BY b.place, a.place`,
      [
        ["fig", "bob"],
        ["fig", "cat"],
        ["pear", "ann"],
        ["apple", "ann"],
      ],
    ],
    [
      `SELECT label FROM (SELECT name AS label, who FROM ${FRUIT} ORDER BY place LIMIT 3) ORDER BY who`,
      [["pear"], ["fig"], ["fig"]],
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, RECORDS);
      expect(rows).toEqual(expected);
    }),
  );
});

describe("an alias for a whole number isn't a column position", () => {
  const ROWS = [
    record(1, {}, { event: "b" }),
    record(2, {}, { event: "b" }),
    record(3, {}, { event: "a" }),
  ];

  it.effect.each([
    [
      "SELECT 2 AS kind, event, count() AS n FROM events GROUP BY kind, event ORDER BY kind, n DESC LIMIT 1",
      [[2, "b", 2]],
    ],
    ["SELECT 0 AS kind, count() FROM events GROUP BY kind", [[0, 3]]],
    ["SELECT -2 AS kind, count() FROM events GROUP BY kind", [[-2, 3]]],
    [
      "SELECT 7 AS kind, event FROM events ORDER BY kind, event",
      [
        [7, "a"],
        [7, "b"],
        [7, "b"],
      ],
    ],
    [
      "SELECT 2 AS kind, count() FROM events GROUP BY kind HAVING kind = 2",
      [[2, 3]],
    ],
    [
      "SELECT 2 AS kind, count() FROM events WHERE event = 'none' GROUP BY kind",
      [],
    ],
    [
      "SELECT 2 AS kind, count() FROM events WHERE event = 'none' ORDER BY kind",
      [[2, 0]],
    ],
    [
      "SELECT 2 AS kind, event FROM events ORDER BY kind, event LIMIT 1 BY kind",
      [[2, "a"]],
    ],
    [
      "SELECT 3 AS kind, event FROM events ORDER BY kind, event LIMIT 1 BY event",
      [
        [3, "a"],
        [3, "b"],
      ],
    ],
    [
      "SELECT event, 9 AS kind, row_number() OVER (PARTITION BY kind ORDER BY kind, uuid) FROM events ORDER BY uuid",
      [
        ["b", 9, 1],
        ["b", 9, 2],
        ["a", 9, 3],
      ],
    ],
    [
      "SELECT kind, n FROM (SELECT 5 AS kind, event, count() AS n FROM events GROUP BY kind, event ORDER BY kind, n LIMIT 1) ORDER BY kind",
      [[5, 1]],
    ],
    [
      "SELECT event, count() FROM events GROUP BY 1 ORDER BY 2 DESC, 1",
      [
        ["b", 2],
        ["a", 1],
      ],
    ],
    ["SELECT 2 AS kind, count() FROM events GROUP BY 1", [[2, 3]]],
    [
      "SELECT event, 1 AS kind FROM events ORDER BY 1, event DESC LIMIT 1 BY kind",
      [["a", 1]],
    ],
    [
      "SELECT 7 AS kind, event FROM events ORDER BY kind, event LIMIT 10001",
      [
        [7, "a"],
        [7, "b"],
        [7, "b"],
      ],
    ],
    [
      "SELECT 'x' AS kind, event FROM events ORDER BY kind, event DESC",
      [
        ["x", "b"],
        ["x", "b"],
        ["x", "a"],
      ],
    ],
    [
      "SELECT NULL AS kind, true AS seen, event, count() FROM events GROUP BY kind, seen, event ORDER BY kind DESC, seen, event",
      [
        [null, true, "a", 1],
        [null, true, "b", 2],
      ],
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, ROWS);
      expect(rows).toEqual(expected);
    }),
  );
});

describe("SELECT DISTINCT ordered by what it selects", () => {
  const ROWS = [
    record(1, {}, { event: "b" }),
    record(2, {}, { event: "b" }),
    record(3, {}, { event: "a" }),
  ];

  it.effect.each([
    ["SELECT DISTINCT event FROM events ORDER BY event", [["a"], ["b"]]],
    ["SELECT DISTINCT event FROM events ORDER BY 1 DESC", [["b"], ["a"]]],
    [
      "SELECT DISTINCT event FROM events ORDER BY lower(event) DESC",
      [["b"], ["a"]],
    ],
    [
      "SELECT DISTINCT upper(event) AS name FROM events ORDER BY upper(event)",
      [["A"], ["B"]],
    ],
    [
      "SELECT DISTINCT 1.5 AS kind, event FROM events ORDER BY kind, event",
      [
        [1.5, "a"],
        [1.5, "b"],
      ],
    ],
    [
      "SELECT DISTINCT event FROM (SELECT event, count() AS n FROM events GROUP BY event) ORDER BY n DESC",
      [["b"], ["a"]],
    ],
    [
      "WITH t AS (SELECT event, count() AS n FROM events GROUP BY event) SELECT DISTINCT event FROM t ORDER BY n DESC",
      [["b"], ["a"]],
    ],
    [
      "SELECT DISTINCT t.event FROM (SELECT event, count() AS n FROM events GROUP BY event) AS t JOIN events AS e ON e.event = t.event ORDER BY t.n DESC",
      [["b"], ["a"]],
    ],
    [
      "SELECT DISTINCT 4 AS kind, event FROM events ORDER BY kind, event",
      [
        [4, "a"],
        [4, "b"],
      ],
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, ROWS);
      expect(rows).toEqual(expected);
    }),
  );
});

describe("row numbers are whole numbers", () => {
  it.effect("in arithmetic", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT uuid, row_number() OVER (ORDER BY uuid) + 1, rank() OVER (ORDER BY event) * 2, dense_rank() OVER (ORDER BY event) - 1 FROM events ORDER BY uuid",
        RECORDS,
      );
      expect(rows.map((row) => row.slice(1))).toEqual([
        [2, 8, 2],
        [3, 4, 1],
        [4, 2, 0],
        [5, 4, 1],
      ]);
    }),
  );
});
