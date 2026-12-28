import { describe, expect, it } from "vitest";

import { R2_SQL } from "../engines/r2-sql.ts";
import { compiled, rejection, sqlOf } from "./testing.ts";

const occurrences = (sql: string, text: string) => sql.split(text).length - 1;

describe("the order of a sorted subquery", () => {
  it.each([
    [
      "goes inside groupArray, by a column the subquery doesn't select",
      "SELECT groupArray(event), groupArrayIf(distinct_id, event != 'a') FROM (SELECT event, distinct_id FROM events ORDER BY timestamp DESC, event)",
      'SELECT coalesce(array_agg("t2"."c0" ORDER BY "t2"."k0" DESC NULLS LAST, "t2"."c0" ASC NULLS LAST) FILTER (WHERE ("t2"."c0" IS NOT NULL)), make_array()) AS "oc0", coalesce(array_agg((CASE WHEN ("t2"."c0" != \'a\') THEN "t2"."c1" END) ORDER BY "t2"."k0" DESC NULLS LAST, "t2"."c0" ASC NULLS LAST)',
    ],
    [
      "goes inside groupArray when the subquery has a LIMIT",
      "SELECT groupArray(event) FROM (SELECT event FROM events ORDER BY event LIMIT 5)",
      'array_agg("t2"."c0" ORDER BY "t2"."c0" ASC NULLS LAST)',
    ],
    [
      "sorts a query with no ORDER BY",
      "SELECT * FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 5",
      'AS "t2" ORDER BY "t2"."k0" DESC NULLS LAST LIMIT 5',
    ],
    [
      "picks the rows of LIMIT … BY",
      "SELECT * FROM (SELECT distinct_id, timestamp FROM events ORDER BY timestamp DESC) LIMIT 1 BY distinct_id",
      'OVER (PARTITION BY "t2"."c0" ORDER BY "t2"."c1" DESC NULLS LAST)',
    ],
    [
      "comes through a JOIN from the left side",
      "WITH a AS (SELECT event FROM events ORDER BY timestamp) SELECT a.event, b.event FROM a LEFT JOIN (SELECT event FROM events ORDER BY event) AS b ON a.event = b.event LIMIT 5",
      ' ORDER BY "t3"."k0" ASC NULLS LAST LIMIT 5',
    ],
    [
      "sorts a query with a window function",
      "SELECT event, count() OVER () FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 5",
      ' AS "t2" ORDER BY "t2"."k0" DESC NULLS LAST LIMIT 5',
    ],
    [
      "gives way to the order of a window function",
      "SELECT event, row_number() OVER (PARTITION BY distinct_id ORDER BY event) FROM (SELECT event, distinct_id FROM events ORDER BY timestamp) LIMIT 5",
      ' AS "t2" ORDER BY "t2"."c1" ASC NULLS LAST, "t2"."c0" ASC NULLS LAST LIMIT 5',
    ],
    [
      "stays when a window function sorts by a constant",
      "SELECT event, count() OVER (PARTITION BY 1 ORDER BY 1) FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 5",
      ' AS "t2" ORDER BY "t2"."k0" DESC NULLS LAST LIMIT 5',
    ],
    [
      "numbers the rows of row_number() OVER ()",
      "SELECT event, row_number() OVER () FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 5",
      'row_number() OVER (ORDER BY "t2"."k0" DESC NULLS LAST)',
    ],
    [
      "numbers the rows of row_number() OVER (ORDER BY 1)",
      "SELECT event, row_number() OVER (ORDER BY 1) FROM (SELECT event FROM events ORDER BY timestamp DESC) LIMIT 5",
      'row_number() OVER (ORDER BY "t2"."k0" DESC NULLS LAST)',
    ],
    [
      "comes through SELECT DISTINCT over a division",
      "SELECT DISTINCT rate FROM (SELECT 1 / toFloat(properties.n) AS rate FROM events ORDER BY rate DESC) LIMIT 1",
      ' ORDER BY (CASE WHEN (NOT isnan("t2"."c0")) THEN "t2"."c0" END) DESC NULLS LAST LIMIT 1',
    ],
    [
      "comes from a sorted UNION ALL",
      "SELECT groupArray(who) FROM ((SELECT event AS who FROM events UNION ALL SELECT distinct_id AS who FROM events) ORDER BY who DESC)",
      'array_agg("t5"."c0" ORDER BY "t5"."c0" DESC NULLS LAST)',
    ],
  ])("%s", (_name, query, expected) => {
    expect(sqlOf(query)).toContain(expected);
  });

  it.each([
    [
      "SELECT c, d FROM (SELECT distinct_id AS d, count() AS c FROM events GROUP BY d ORDER BY c DESC, d LIMIT 10)",
      'SELECT "t2"."c1" AS "oc0", "t2"."c0" AS "oc1"',
    ],
    [
      "WITH people AS (SELECT distinct_id AS d, count() AS c FROM events GROUP BY d ORDER BY c DESC, d LIMIT 10) SELECT c, d FROM people",
      'SELECT "t3"."c1" AS "oc0", "t3"."c0" AS "oc1"',
    ],
    [
      "SELECT c, d FROM (SELECT distinct_id AS d, count() AS c FROM events GROUP BY d) ORDER BY d",
      'SELECT "t2"."c1" AS "oc0", "t2"."c0" AS "oc1"',
    ],
    [
      "SELECT * FROM (SELECT event, row_number() OVER (PARTITION BY distinct_id) AS n FROM (SELECT event, distinct_id FROM events ORDER BY timestamp)) LIMIT 5",
      '"t2"."c1" AS "ok0", "t2"."k0" AS "ok1"',
    ],
  ])("never reuses the name of a sort column: %s", (query, expected) => {
    expect(sqlOf(query)).toContain(expected);
  });

  it.each([
    "SELECT b, a FROM (SELECT event AS a, uuid AS b FROM events ORDER BY a) LIMIT 5",
    "SELECT b, a FROM (SELECT event AS a, uuid AS b FROM events) ORDER BY a LIMIT 5",
  ])("gives no output column the name of a sort column: %s", (query) => {
    expect(sqlOf(query)).toMatch(
      /^SELECT "t2"\."c1" AS "oc0", "t2"\."c0" AS "oc1".* ORDER BY "t2"\."c0"/u,
    );
  });

  it.each([
    "SELECT sum(n) AS total, toString(h) AS hour FROM (SELECT toHour(timestamp) AS h, event AS e, count() AS n FROM events GROUP BY h, e) GROUP BY hour ORDER BY total DESC LIMIT 5",
    "SELECT sum(n) AS total, toString(h) AS hour FROM (SELECT toHour(timestamp) AS h, event AS e, count() AS n FROM events GROUP BY h, e) GROUP BY hour ORDER BY total DESC LIMIT 1 BY total",
    "WITH hours AS (SELECT toHour(timestamp) AS h, count() AS n FROM events GROUP BY h) SELECT sum(n) AS total FROM hours GROUP BY toString(h) ORDER BY total",
    "SELECT n + 1 AS more, toString(h) AS hour FROM (SELECT toHour(timestamp) AS h, count() AS n FROM events GROUP BY h) ORDER BY more",
    "SELECT count() AS n, toDate(t) AS day FROM (SELECT timestamp AS t FROM events) GROUP BY day ORDER BY n DESC LIMIT 5",
    "SELECT sum(n) AS total FROM (SELECT toHour(timestamp) AS h, count() AS n FROM events GROUP BY h) HAVING max(toString(h)) != '1' ORDER BY total",
  ])("gives no output column the name of a column it reads: %s", (query) => {
    expect(sqlOf(query)).toMatch(/ AS "oc0"/u);
  });

  it("groups by a column without its cast, which would take its place in ORDER BY", () => {
    expect(
      sqlOf(
        "SELECT toString(h) AS hour, count() FROM (SELECT toHour(timestamp) AS h FROM events) GROUP BY h, hour ORDER BY h",
      ),
    ).toContain('GROUP BY "t2"."c0" ORDER BY "t2"."c0"');
  });

  it("sorts a limited subquery by the name of its added key", () => {
    expect(
      sqlOf(
        "SELECT u, e FROM (SELECT uuid AS u, event AS e FROM events ORDER BY lower(event), uuid LIMIT 3000) LIMIT 200",
      ),
    ).toContain(
      `translate("t1"."event", 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') AS "k0", "t1"."uuid" AS "k1" FROM "openhawk_scoped_events" AS "t1" ORDER BY "k0" ASC NULLS LAST, "t1"."uuid" ASC NULLS LAST LIMIT 3000)`,
    );
  });

  it("sorts a limited subquery by the name of a key it selects", () => {
    expect(
      sqlOf(
        "SELECT u, v FROM (SELECT uuid AS u, event AS v, lower(event) AS e FROM events ORDER BY e, u LIMIT 3000) LIMIT 200",
      ),
    ).toContain(
      'ORDER BY "c2" ASC NULLS LAST, "t1"."uuid" ASC NULLS LAST LIMIT 3000)',
    );
  });

  it("adds no column to the results", () => {
    const { columns } = compiled(
      "SELECT * FROM (SELECT event FROM events ORDER BY timestamp DESC, distinct_id) LIMIT 5",
    );
    expect(columns.map(({ label }) => label)).toEqual(["event"]);
  });

  it.each([
    "SELECT event FROM (SELECT event, timestamp FROM events ORDER BY timestamp DESC) ORDER BY event LIMIT 5",
    "SELECT count(), max(event), any(event), argMax(event, event) FROM (SELECT event FROM events ORDER BY timestamp)",
    "SELECT groupUniqArray(event) FROM (SELECT event FROM events ORDER BY timestamp)",
    "SELECT event, count() FROM (SELECT event FROM events ORDER BY timestamp) GROUP BY event",
    "SELECT DISTINCT event FROM (SELECT event FROM events ORDER BY timestamp) LIMIT 5",
    "SELECT groupArray(b.event) FROM (SELECT event FROM events) AS a JOIN (SELECT event FROM events ORDER BY timestamp) AS b ON a.event = b.event",
    "SELECT event, count(), row_number() OVER () FROM (SELECT event FROM events ORDER BY timestamp) GROUP BY event",
    "SELECT count(), row_number() OVER () FROM (SELECT event FROM events ORDER BY timestamp)",
    "SELECT row_number() OVER (ORDER BY event), row_number() OVER (ORDER BY distinct_id) FROM (SELECT event, distinct_id FROM events ORDER BY timestamp) LIMIT 5",
    "SELECT count() FROM events WHERE event IN (SELECT event FROM (SELECT event FROM events ORDER BY timestamp))",
  ])("isn't added where nothing keeps it: %s", (query) => {
    const sql = sqlOf(query);
    expect(sql).not.toContain('"k0"');
    expect(occurrences(sql, "ORDER BY")).toBe(
      occurrences(query, "ORDER BY") + (query.includes("argMax") ? 1 : 0),
    );
  });

  it.each([
    "SELECT * FROM (SELECT event FROM events ORDER BY timestamp) LIMIT 20000",
    "SELECT event FROM (SELECT event, distinct_id FROM events ORDER BY event, distinct_id) LIMIT 20000",
  ])("refuses over 10,000 rows sorted by a column left out: %s", (query) => {
    expect(rejection(query)).toBe("limit_too_large");
  });

  it.each([
    [
      "SELECT event FROM (SELECT event FROM events ORDER BY event) LIMIT 20000",
      [{ index: 0, direction: "asc", nulls: "last" }],
    ],
    [
      "SELECT * FROM (SELECT event, distinct_id FROM events ORDER BY distinct_id DESC) LIMIT 1 BY event LIMIT 20000",
      [{ index: 1, direction: "desc", nulls: "last" }],
    ],
    [
      "SELECT * FROM (SELECT event, count() AS c FROM events GROUP BY event ORDER BY c DESC NULLS FIRST, event) LIMIT 20000",
      [
        { index: 1, direction: "desc", nulls: "first" },
        { index: 0, direction: "asc", nulls: "last" },
      ],
    ],
    [
      "SELECT event, rate FROM (SELECT event, 1 / toFloat(properties.n) AS rate FROM events ORDER BY rate DESC) LIMIT 20000",
      [{ index: 1, direction: "desc", nulls: "last" }],
    ],
  ])("sorts over 10,000 rows after they are read: %s", (query, order) => {
    expect(compiled(query).pack?.order).toEqual(order);
  });

  it("refuses a window over repeated aliases that double at once", () => {
    const doubled = Array.from(
      { length: 25 },
      (_value, index) => `concat(a${index}, a${index}) AS a${index + 1}`,
    ).join(", ");
    expect(
      rejection(
        `SELECT event AS a0, ${doubled}, row_number() OVER (ORDER BY a25) FROM (SELECT event FROM events ORDER BY timestamp) LIMIT 5`,
      ),
    ).toBe("too_complex");
  });

  it("still refuses SQL over the size limit", () => {
    const sorted = `SELECT event FROM events ORDER BY concat(event, '${"x".repeat(25_000)}') LIMIT 1 BY event`;
    const env = { engine: { ...R2_SQL, maxSqlBytes: 60_000 } };
    expect(sqlOf(`SELECT count() FROM (${sorted})`, env)).toContain("count(*)");
    expect(rejection(`SELECT * FROM (${sorted})`, env)).toBe("too_complex");
  });
});
