import { describe, expect, it } from "vitest";

import { compiled, sqlOf } from "./testing.ts";

const recent = (limit: string) =>
  `(SELECT event, timestamp FROM events ORDER BY timestamp DESC${limit}) WHERE event != 'b'`;

const LIMITS = ["", " LIMIT 1000", " LIMIT 10000", " LIMIT 1000 OFFSET 5"];

const TRAILING = /1 AS "_n", "t\d+"."timestamp" AS "k0" FROM/gu;
const SORTED = /ORDER BY "t\d+"."k0" DESC NULLS LAST LIMIT/gu;

describe("a sort key that the outer query leaves out", () => {
  it.each(
    LIMITS.flatMap((limit): [string, number][] => [
      [`SELECT event FROM ${recent(limit)} LIMIT 5`, 1],
      [`SELECT (SELECT event FROM ${recent(limit)} LIMIT 1)`, 1],
      [
        `SELECT count() FROM events WHERE event IN (SELECT event FROM ${recent(limit)} LIMIT 5)`,
        1,
      ],
      [
        `SELECT event FROM ${recent(limit)} LIMIT 5 UNION ALL SELECT event FROM ${recent(limit)} LIMIT 5`,
        2,
      ],
      [
        `WITH a AS (SELECT event, timestamp FROM events ORDER BY timestamp DESC${limit}) SELECT event FROM a WHERE event != 'b' LIMIT 5`,
        1,
      ],
    ]),
  )("is read from a copy after the other columns: %s", (query, times) => {
    const sql = sqlOf(query);
    expect(sql.match(TRAILING)).toHaveLength(times);
    expect(sql.match(SORTED)).toHaveLength(times);
  });

  it("is copied by LIMIT … BY too", () => {
    const sql = sqlOf(
      "SELECT event FROM (SELECT event, timestamp, distinct_id FROM events ORDER BY timestamp DESC LIMIT 1 BY distinct_id LIMIT 200) WHERE event != 'b' LIMIT 5",
    );
    expect(sql).toMatch(/"t\d+"."_n" AS "_n", "t\d+"."k0" AS "k0" FROM/u);
    expect(sql.match(SORTED)).toHaveLength(1);
  });

  it("is passed on through a query without a LIMIT", () => {
    const sql = sqlOf(
      `SELECT event FROM (SELECT event FROM ${recent(" LIMIT 1000")}) WHERE event != 'c' LIMIT 5`,
    );
    expect(sql).toMatch(/"t\d+"."_n" AS "_n", "t\d+"."k0" AS "k0" FROM/u);
    expect(sql.match(SORTED)).toHaveLength(1);
  });

  it("is read from the copy when the outer query sorts by it", () => {
    expect(
      sqlOf(
        "SELECT u, v FROM (SELECT uuid AS u, event AS v, lower(event) AS e FROM events ORDER BY e, u LIMIT 3000) ORDER BY e, u LIMIT 200",
      ),
    ).toContain(
      'ORDER BY "t2"."k0" ASC NULLS LAST, "t2"."c0" ASC NULLS LAST LIMIT 200',
    );
  });

  it("is copied after the columns of a sorted UNION ALL", () => {
    const sql = sqlOf(
      "SELECT who FROM ((SELECT event AS who, timestamp AS at FROM events UNION ALL SELECT distinct_id AS who, timestamp AS at FROM events) ORDER BY at DESC LIMIT 1000) WHERE who != 'b' LIMIT 5",
    );
    expect(sql).toMatch(/"t\d+"."_n" AS "_n", "t\d+"."c1" AS "k0" FROM/u);
    expect(sql.match(SORTED)).toHaveLength(1);
  });

  it("stays out of the results", () => {
    const { columns } = compiled(
      `SELECT * FROM (SELECT event FROM ${recent(" LIMIT 1000")} LIMIT 9) WHERE event != 'c' LIMIT 5`,
    );
    expect(columns.map(({ label }) => label)).toEqual(["event"]);
  });

  it.each([
    "SELECT event, timestamp FROM (SELECT event, timestamp FROM events ORDER BY timestamp LIMIT 9) WHERE event != 'b' LIMIT 5",
    "SELECT count() FROM (SELECT event, timestamp FROM events ORDER BY timestamp LIMIT 9) WHERE event != 'b'",
    "SELECT DISTINCT d FROM (SELECT distinct_id AS d, count() AS n FROM events GROUP BY d ORDER BY n DESC LIMIT 9) ORDER BY n DESC LIMIT 5",
    "SELECT event FROM (SELECT event, (SELECT count() FROM events) AS n FROM events ORDER BY n LIMIT 9) LIMIT 5",
  ])("isn't copied where that isn't needed: %s", (query) => {
    expect(sqlOf(query)).not.toContain('"k0"');
  });
});
