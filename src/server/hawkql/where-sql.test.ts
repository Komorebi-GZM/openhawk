import { describe, expect, it } from "@effect/vitest";

import { sqlOf } from "./compile/testing.ts";
import { R2_SQL } from "./engines/r2-sql.ts";

const DATE = "toDate(properties.x) > '2026-01-01'";
const GUARDED = " THEN 1 ELSE 0 END) ELSE 0 END) = 1";
const whereOf = (where: string, engine = R2_SQL) => {
  const sql = sqlOf(`SELECT count() FROM events WHERE ${where}`, { engine });
  return sql.slice(sql.indexOf(" WHERE ") + " WHERE ".length);
};

describe("a part of WHERE that can fail", () => {
  it.each([
    [`event != 'a' AND ${DATE}`, `("t1"."event" != 'a')`],
    [`${DATE} AND event LIKE 'a%'`, `("t1"."event" LIKE 'a%')`],
    [`properties.x::int > 1 AND event != 'a'`, `("t1"."event" != 'a')`],
    [`5 % length(event) = 1 AND event != 'a'`, `("t1"."event" != 'a')`],
  ])("only runs on the rows the others keep: %s", (where, others) => {
    const text = whereOf(where);
    expect(text.startsWith(`(${others} AND (CASE WHEN ${others} THEN `)).toBe(
      true,
    );
    expect(text).toContain("ELSE 0 END) = 1) LIMIT");
  });

  it.each([
    DATE,
    "event != 'a' AND distinct_id != 'b'",
    `${DATE} AND uuid IN (SELECT uuid FROM events)`,
    `event != 'a' AND toDate(properties.x) IN (SELECT toDate(timestamp) FROM events)`,
  ])("stays as it is without others to copy, or in a subquery: %s", (where) => {
    expect(whereOf(where)).not.toContain(GUARDED);
  });

  it.each([
    ["uuid IN (SELECT uuid FROM events LIMIT 5)", 1],
    ["uuid NOT IN (SELECT uuid FROM events LIMIT 5)", 1],
    ["distinct_id = (SELECT max(distinct_id) FROM events)", 1],
    [
      "toDate(properties.y) IN (SELECT toDate(timestamp) FROM events LIMIT 5)",
      1,
    ],
    ["(event = 'b' OR uuid IN (SELECT uuid FROM events LIMIT 5))", 1],
    [
      "uuid IN (SELECT uuid FROM events LIMIT 5) AND toDate(properties.y) IN (SELECT toDate(timestamp) FROM events LIMIT 5)",
      2,
    ],
  ] as const)("never repeats a part with a subquery: %s", (parts, reads) => {
    for (const [where, guarded] of [
      [`${parts} AND ${DATE}`, false],
      [`${DATE} AND ${parts} AND event != 'a'`, true],
    ] as const) {
      const text = whereOf(where);
      expect(text.split('"openhawk_scoped_events"')).toHaveLength(reads + 1);
      expect(text.includes(GUARDED)).toBe(guarded);
    }
  });

  it("reads a WITH that has a LIMIT as often as the query does", () => {
    const sql = sqlOf(
      `WITH d AS (SELECT uuid, event, properties FROM events LIMIT 5) SELECT count() FROM d WHERE event != 'a' AND uuid IN (SELECT uuid FROM d) AND ${DATE}`,
    );
    expect(sql).toContain(GUARDED);
    expect(sql.split('"openhawk_scoped_events"')).toHaveLength(2);
    expect(sql.match(/FROM "q\d+"/gu) ?? []).toHaveLength(2);
  });

  it("leaves HAVING as it is", () => {
    expect(
      sqlOf(
        `SELECT event, max(properties.x) AS x FROM events GROUP BY event HAVING event != 'a' AND toDate(x) > '2026-01-01'`,
      ),
    ).not.toContain(GUARDED);
  });

  it("stays as it is when the SQL gets too long", () => {
    const long = "k".repeat(30_000);
    expect(
      whereOf(`event != '${long}' AND ${DATE}`, {
        ...R2_SQL,
        maxSqlBytes: 60_000,
      }),
    ).toMatch(/^\(\("t1"\."event" != 'k+'\) AND coalesce\(/u);
  });
});
