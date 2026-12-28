import { describe, expect, it } from "vitest";

import { sqlOf } from "./testing.ts";

const HOURS =
  "(SELECT toHour(timestamp) AS h, count() AS n FROM events GROUP BY h)";

describe("expressions that differ only by a cast", () => {
  it("are counted once in a quantile and a count", () => {
    const sql = sqlOf(`SELECT quantile(0.9)(h), count(h) FROM ${HOURS}`);
    expect(sql).toContain('count("t2"."c0") AS "oc1"');
    expect(sql).not.toContain("count(CAST(");
  });

  it.each([
    [
      `SELECT toString(h) AS hour, sum(n) AS total FROM ${HOURS} GROUP BY h, hour ORDER BY h DESC`,
      ' GROUP BY "t2"."c0" ORDER BY "t2"."c0" DESC',
    ],
    [
      `SELECT toString(h) AS hour, h FROM ${HOURS} GROUP BY hour, h ORDER BY h`,
      ' GROUP BY "t2"."c0" ORDER BY "t2"."c0" ASC',
    ],
    [
      "SELECT toHour(timestamp) AS a, toString(toHour(timestamp)) AS b, count() FROM events GROUP BY a, b",
      ` GROUP BY CAST(date_part('hour', "t1"."timestamp") AS BIGINT) LIMIT`,
    ],
    [
      "SELECT DISTINCT toString(toHour(timestamp)) AS b, toHour(timestamp) AS a FROM events",
      " GROUP BY 2 LIMIT",
    ],
    [
      `SELECT toString(h) AS hour, sum(n) AS total FROM ${HOURS} GROUP BY hour`,
      ' GROUP BY CAST("t2"."c0" AS VARCHAR) LIMIT',
    ],
  ])("are grouped by once: %s", (query, expected) => {
    expect(sqlOf(query)).toContain(expected);
  });
});
