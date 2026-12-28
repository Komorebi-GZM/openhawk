import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { compiled, sqlOf, withScope } from "./testing.ts";

beforeAll(() => loadParser());

const NUMERIC = "^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$";

describe("argMax/argMin tie-break", () => {
  it("breaks timestamp ties by uuid, then by the value, so ties can't vary", () => {
    const result = compiled(
      "select argMax(toString(properties.v), timestamp) from events",
    );
    expect(result.sql).toContain(
      `"t1"."timestamp" ASC NULLS FIRST, "t1"."uuid" ASC NULLS FIRST, json_as_text("t1"."properties", 'v') ASC NULLS FIRST)`,
    );
    expect(result.physicalColumns).toContain("uuid");
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it("breaks ties by the value alone over a derived table with no uuid", () => {
    const sql = sqlOf(
      "select argMin(v, t) from (select toString(properties.v) as v, timestamp as t from events)",
    );
    expect(sql).toContain(
      `last_value("t2"."c0" ORDER BY ("t2"."c0" IS NOT NULL) ASC, "t2"."c1" DESC NULLS FIRST, "t2"."c0" ASC NULLS FIRST)`,
    );
  });

  it("uses the uuid of every events relation in a join", () => {
    const sql = sqlOf(
      "select argMax(a.event, b.timestamp) from events a inner join events b on a.uuid = b.uuid",
    );
    expect(sql).toContain(
      `"t1"."uuid" ASC NULLS FIRST, "t2"."uuid" ASC NULLS FIRST`,
    );
  });
});

describe("toFloat never hides an infinity", () => {
  it("makes '1e400' and other out-of-range text NULL", () => {
    const sql = sqlOf("select toFloat(properties.n) from events");
    const numeric = `(CASE WHEN regexp_like(json_as_text("t1"."properties", 'n'), '${NUMERIC}') THEN json_as_text("t1"."properties", 'n') END)`;
    expect(sql).toContain(
      `(CASE WHEN (abs(CAST(${numeric} AS DOUBLE)) <= 1.7976931348623157e308) THEN CAST(${numeric} AS DOUBLE) END)`,
    );
  });

  it("guards a float that may already be NaN or infinite", () => {
    const result = compiled(
      "select toFloat(sum(toFloat(properties.n))) from events",
    );
    expect(result.sql).toMatch(
      /^SELECT \(CASE WHEN \(abs\(sum\(.*\)\) <= 1\.7976931348623157e308\) THEN sum\(/u,
    );
    expect(result.columns[0]?.ty).toEqual({ base: "float", nullable: true });
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it("leaves integers a plain cast", () => {
    expect(sqlOf("select toFloat(count()) from events")).toContain(
      "CAST(count(*) AS DOUBLE)",
    );
  });
});
