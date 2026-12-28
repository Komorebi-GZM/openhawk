import { describe, expect, it } from "vitest";

import { compiled, sqlOf } from "./testing.ts";

const people = (rest: string) =>
  `(SELECT distinct_id AS who, uniq(event) AS kinds, count() AS total FROM events GROUP BY who${rest})`;

const TOP = people(" ORDER BY kinds DESC LIMIT 200");

const LATER = "ORDER BY kinds DESC, total DESC, who LIMIT 5";

const GUARDS = /ORDER BY \(CASE WHEN \([^=]+ >= \S+\) THEN /gu;

describe("an outer order over a grouped, limited subquery", () => {
  it("sorts by its first key through the count of rows", () => {
    expect(
      sqlOf(
        `SELECT kinds, total, who FROM ${TOP} ORDER BY kinds DESC, total DESC LIMIT 5`,
      ),
    ).toMatch(
      /ORDER BY \(CASE WHEN \("t2"\."_n" >= 0\) THEN "t2"\."c1" END\) DESC NULLS LAST, "t2"\."c2" DESC NULLS LAST LIMIT 5$/u,
    );
  });

  it("sorts by the copy of a key that it leaves out", () => {
    expect(sqlOf(`SELECT who FROM ${TOP} ${LATER}`)).toContain(
      'ORDER BY (CASE WHEN ("t2"."_n" >= 0) THEN "t2"."k0" END) DESC NULLS LAST, "t2"."c2" DESC',
    );
  });

  it.each([
    `SELECT kinds, sum(total) AS sum FROM ${TOP} GROUP BY kinds ORDER BY kinds DESC, sum LIMIT 5`,
    `SELECT DISTINCT kinds, total FROM ${TOP} ORDER BY kinds DESC, total LIMIT 5`,
  ])("adds the counts up in a grouped query: %s", (query) => {
    expect(sqlOf(query)).toContain(
      'ORDER BY (CASE WHEN (sum("t2"."_n") >= 0) THEN "t2"."c1" END) DESC',
    );
  });

  it.each([
    `SELECT who FROM ${people(" ORDER BY uniq(event) DESC LIMIT 200")} ${LATER}`,
    `SELECT who FROM ${people(" ORDER BY kinds DESC LIMIT 1 BY who LIMIT 200")} ${LATER}`,
    `SELECT who FROM ${people(" ORDER BY kinds DESC LIMIT 1 BY who")} ${LATER}`,
    `SELECT who FROM ${people(" LIMIT 200")} ${LATER}`,
    `SELECT who FROM ${TOP} ORDER BY coalesce(kinds, 0) DESC, who LIMIT 5`,
    `SELECT who FROM ${TOP} ORDER BY kinds * 1 DESC, who LIMIT 5`,
    `SELECT who FROM (SELECT who, toFloat(kinds) AS kinds FROM ${TOP}) ORDER BY kinds DESC, who LIMIT 5`,
    "SELECT who FROM (SELECT distinct_id AS who, uniq(event) AS kinds, uniq(event) AS same FROM events GROUP BY who ORDER BY same DESC LIMIT 200) ORDER BY kinds DESC, who LIMIT 5",
    `SELECT who FROM ${TOP} ORDER BY kinds, who LIMIT 5`,
    `SELECT who FROM ${TOP} ORDER BY total DESC, kinds DESC LIMIT 5`,
    `SELECT who FROM ${people(` ${LATER}`)} LIMIT 5`,
    `SELECT who FROM (SELECT who, total, kinds FROM ${TOP}) ORDER BY kinds DESC, who LIMIT 5`,
    `SELECT who FROM (SELECT who, total, kinds FROM ${TOP} ORDER BY total) ORDER BY kinds DESC, who LIMIT 5`,
    `SELECT who FROM (SELECT who, kinds FROM ${people("")} LIMIT 200) ORDER BY kinds DESC, who LIMIT 5`,
    `SELECT who FROM (SELECT DISTINCT distinct_id AS who, event AS kinds FROM events LIMIT 200) ORDER BY kinds DESC, who LIMIT 5`,
    `WITH top AS ${TOP} SELECT who FROM top ORDER BY kinds DESC, who LIMIT 5`,
    `SELECT count() FROM events WHERE distinct_id IN (SELECT who FROM ${TOP} ORDER BY kinds DESC, who LIMIT 5)`,
    `SELECT (SELECT who FROM ${TOP} ORDER BY kinds DESC, who LIMIT 1)`,
    "SELECT $pageview_count, session_id FROM (SELECT session_id, $pageview_count FROM sessions ORDER BY $pageview_count DESC LIMIT 1000) ORDER BY $pageview_count DESC, session_id LIMIT 90",
  ])("is guarded once: %s", (query) => {
    expect(sqlOf(query).match(GUARDS)).toHaveLength(1);
  });

  it("gets another guard on every level", () => {
    const sql = sqlOf(
      `SELECT who FROM (SELECT who, total, kinds FROM (SELECT who, total, kinds FROM ${TOP} ORDER BY kinds DESC, total DESC LIMIT 100) ${LATER}) ORDER BY kinds DESC, total DESC, who DESC LIMIT 3`,
    );
    expect(sql.match(/CASE WHEN \("t\d+"\."_n" >= [^T]+ THEN/gu)).toEqual([
      'CASE WHEN ("t2"."_n" >= 0) THEN',
      'CASE WHEN ("t3"."_n" >= (-1)) THEN',
      'CASE WHEN ("t4"."_n" >= (-2)) THEN',
    ]);
  });

  it.each([
    `WITH top AS ${TOP} SELECT who FROM (SELECT * FROM top) ${LATER}`,
    `SELECT who FROM (SELECT * FROM ${TOP} WHERE total > 1) ${LATER}`,
    `SELECT who FROM (SELECT DISTINCT who, total, kinds FROM ${TOP}) ORDER BY kinds DESC, who LIMIT 5`,
    `SELECT who FROM (SELECT who, kinds, row_number() OVER (ORDER BY who) AS place FROM ${TOP}) ORDER BY kinds DESC, who LIMIT 5`,
  ])("counts only the guarded levels below: %s", (query) => {
    expect(sqlOf(query).match(GUARDS)).toHaveLength(1);
    expect(sqlOf(query)).toMatch(/"_n" >= 0\) THEN/u);
  });

  it("still sorts over 10,000 rows after they are read", () => {
    expect(
      compiled(
        `SELECT kinds, who FROM ${TOP} ORDER BY kinds DESC, who LIMIT 20000`,
      ).pack?.order,
    ).toEqual([
      { index: 0, direction: "desc", nulls: "last" },
      { index: 1, direction: "asc", nulls: "last" },
    ]);
  });
});

describe("partitions over a grouped, limited subquery", () => {
  const BETWEEN = `(SELECT kinds, total, who FROM ${TOP} WHERE total > 1)`;

  it("guards LIMIT … BY and gives the order another guard", () => {
    expect(
      sqlOf(
        `SELECT who, kinds, total FROM ${BETWEEN} ${LATER.replace("LIMIT 5", "LIMIT 3 BY kinds LIMIT 5")}`,
      ),
    ).toContain(
      'OVER (PARTITION BY (CASE WHEN ("t3"."_n" >= 0) THEN "t3"."oc0" END) ORDER BY (CASE WHEN ("t3"."_n" >= (-1)) THEN "t3"."oc0" END) DESC NULLS LAST, "t3"."oc1" DESC',
    );
  });

  it("guards every key of a window", () => {
    expect(
      sqlOf(
        `SELECT who, row_number() OVER (PARTITION BY kinds, total ORDER BY who) AS place FROM ${BETWEEN} ORDER BY who LIMIT 5`,
      ),
    ).toContain(
      'OVER (PARTITION BY (CASE WHEN ("t3"."_n" >= 0) THEN "t3"."oc0" END), (CASE WHEN ("t3"."_n" >= 0) THEN "t3"."oc1" END) ORDER BY "t3"."oc2" ASC',
    );
  });

  it("gives an order next to a window another guard, and so does the next level", () => {
    const sql = sqlOf(
      `SELECT who FROM (SELECT who, kinds, row_number() OVER (PARTITION BY kinds ORDER BY total DESC) AS place FROM ${TOP} ORDER BY kinds, who LIMIT 100) WHERE place < 4 ORDER BY kinds, who DESC LIMIT 5`,
    );
    expect(sql.match(/"_n" >= [^T]+ THEN/gu)).toEqual([
      '"_n" >= 0) THEN',
      '"_n" >= (-1)) THEN',
      '"_n" >= (-2)) THEN',
    ]);
  });

  it("adds the counts up in a grouped query", () => {
    expect(
      sqlOf(
        `SELECT kinds, who, max(total) AS most FROM ${TOP} GROUP BY kinds, who ORDER BY most, who LIMIT 1 BY kinds LIMIT 5`,
      ),
    ).toContain(
      'OVER (PARTITION BY (CASE WHEN (sum("t2"."_n") >= 0) THEN "t2"."c1" END) ORDER BY',
    );
  });

  it("looks through UNION ALL", () => {
    expect(
      sqlOf(
        `SELECT DISTINCT kinds, total FROM (SELECT * FROM ${TOP} UNION ALL SELECT * FROM ${TOP} WHERE 1 = 0) ORDER BY kinds DESC, total LIMIT 5`,
      ).match(GUARDS),
    ).toHaveLength(1);
  });

  it.each([
    `SELECT who, count() OVER (PARTITION BY kinds) AS same FROM ${BETWEEN} LIMIT 5`,
    `SELECT who, row_number() OVER (PARTITION BY kinds ORDER BY who) AS place FROM ${people("")} LIMIT 5`,
    "SELECT event FROM (SELECT event, distinct_id AS who FROM events LIMIT 200) ORDER BY who LIMIT 1 BY event LIMIT 5",
  ])("stay as they were without later keys or such a source: %s", (query) => {
    expect(sqlOf(query)).not.toMatch(/PARTITION BY \(CASE/u);
  });
});

describe("a window without a partition over a grouped, limited subquery", () => {
  it.each(["row_number()", "sum(total)"])(
    "guards its first key and gives the outer order another guard: %s",
    (call) => {
      expect(
        sqlOf(
          `SELECT who, ${call} OVER (ORDER BY kinds DESC, total DESC, who) AS place FROM (SELECT kinds, total, who FROM ${TOP} WHERE total > 1) ${LATER}`,
        ).match(/ORDER BY \(CASE WHEN .+? DESC NULLS LAST, "t3"\."oc1"/gu),
      ).toEqual([
        'ORDER BY (CASE WHEN ("t3"."_n" >= 0) THEN "t3"."oc0" END) DESC NULLS LAST, "t3"."oc1"',
        'ORDER BY (CASE WHEN ("t3"."_n" >= (-1)) THEN "t3"."k0" END) DESC NULLS LAST, "t3"."oc1"',
      ]);
    },
  );

  it.each([
    [
      `SELECT who, row_number() OVER (ORDER BY kinds DESC, who) AS place FROM ${TOP} ORDER BY who LIMIT 5`,
      'OVER (ORDER BY (CASE WHEN ("t2"."_n" >= 0) THEN "t2"."c1" END) DESC',
    ],
    [
      `SELECT kinds, who, row_number() OVER (ORDER BY kinds DESC, count(), who) AS place FROM ${TOP} GROUP BY kinds, who ORDER BY who LIMIT 5`,
      'OVER (ORDER BY (CASE WHEN (sum("t2"."_n") >= 0) THEN "t2"."c1" END) DESC',
    ],
  ])("is guarded straight over it and in a grouped query: %s", (query, sql) => {
    expect(sqlOf(query)).toContain(sql);
  });
});

describe("an order that needs no guard", () => {
  it.each([
    `SELECT who FROM ${TOP} LIMIT 5`,
    `SELECT who FROM ${TOP} ORDER BY kinds DESC LIMIT 5`,
    `SELECT who FROM ${people(" ORDER BY kinds DESC")} ${LATER}`,
    `SELECT a.who FROM ${TOP} AS a JOIN (SELECT DISTINCT distinct_id AS id FROM events) AS b ON a.who = b.id ORDER BY a.kinds DESC, a.who LIMIT 5`,
    "SELECT who FROM (SELECT distinct_id AS who, event AS kinds FROM events ORDER BY kinds DESC LIMIT 200) ORDER BY kinds DESC, who LIMIT 5",
  ])("is printed as it was: %s", (query) => {
    expect(sqlOf(query)).not.toMatch(GUARDS);
  });
});
