import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { rejection } from "../hawkql/compile/testing.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const RECORDS = [
  record(1, { place: 3 }, { event: "pear", distinct_id: "ann" }),
  record(2, { place: 1 }, { event: "fig", distinct_id: "bob" }),
  record(3, { place: 2 }, { event: "fig", distinct_id: "ann" }),
];

describe("SELECT * over columns without an alias", () => {
  it.effect.each([
    [
      "SELECT * FROM (SELECT event, count() FROM events GROUP BY event) ORDER BY event",
      ["event", "count()"],
      [
        ["fig", 2],
        ["pear", 1],
      ],
    ],
    [
      "WITH totals AS (SELECT count(DISTINCT events.distinct_id), max(toInt(properties.place)) FROM events) SELECT * FROM totals",
      ["count(DISTINCT events.distinct_id)", "max(toInt(properties.place))"],
      [[2, 3]],
    ],
    [
      "SELECT t.* FROM (SELECT countIf(event = 'fig' AND distinct_id LIKE 'a%') FROM events) AS t",
      ["countIf(and(equals(event, 'fig'), like(distinct_id, 'a')))"],
      [[1]],
    ],
    [
      "SELECT * FROM (SELECT * FROM (SELECT count() FROM events))",
      ["count()"],
      [[3]],
    ],
    [
      "SELECT * FROM (SELECT count() FROM events) AS a CROSS JOIN (SELECT count() FROM events WHERE event = 'fig') AS b",
      ["count()", "count()"],
      [[3, 2]],
    ],
    [
      "SELECT * FROM (SELECT max(1.0), max(2) FROM events)",
      ["max(1.0)", "max(2)"],
      [[1, 2]],
    ],
    [
      "SELECT `count()` + 1 AS more FROM (SELECT count() FROM events)",
      ["more"],
      [[4]],
    ],
    [
      "SELECT * FROM (SELECT CASE WHEN event = 'fig' THEN 1 ELSE 2 END, count() FROM events GROUP BY event) ORDER BY 1",
      ["if(equals(event, 'fig'), 1, 2)", "count()"],
      [
        [1, 2],
        [2, 1],
      ],
    ],
    [
      "SELECT * FROM (SELECT count() + 1, 7 FROM events)",
      ["plus(count(), 1)", "7"],
      [[4, 7]],
    ],
  ] as const)("%s", ([query, labels, expected]) =>
    Effect.gen(function* () {
      const { compiled, rows } = yield* runOnStandIn(query, RECORDS);
      expect(compiled.columns.map(({ label }) => label)).toEqual(labels);
      expect(rows).toEqual(expected);
    }),
  );

  it("asks for an alias when it can't name one", () => {
    expect(
      rejection(
        "SELECT * FROM (SELECT event, event IN (SELECT event FROM events) FROM events)",
      ),
    ).toBe("unsupported_syntax");
  });
});
