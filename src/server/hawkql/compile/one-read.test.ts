import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { tableReferences } from "../../testing/table-references.ts";
import { bookshopQuery } from "../testing/bookshop-queries.ts";
import { compiled, withScope } from "./testing.ts";

beforeAll(() => loadParser());

describe("a query that names events once", () => {
  it.each([
    ["salesByGenre", "LIMIT 10000"],
    ["samplesAndSales", "LIMIT 1"],
    ["topAuthors", ""],
    ["currentWishlists", "LIMIT 1"],
    ["wishlistReminders", "LIMIT 1"],
    ["wishlistsBy", ""],
  ])(
    "%s compiles to one events read the lake checker accepts",
    (name, limit) => {
      const result = compiled(`${bookshopQuery(name)} ${limit}`);
      expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
      expect(tableReferences(result.sql, "openhawk_scoped_events")).toBe(1);
      expect(result.probe).toBe(false);
      expect(result.sql).toContain(
        `CAST('2026-12-15T12:00:00.000000Z' AS TIMESTAMP)`,
      );
    },
  );

  it("resolves person_id through person_key", () => {
    const { sql } = compiled(bookshopQuery("samplesAndSales"));
    expect(sql).toContain(`"person_key"`);
    expect(sql).toContain(`bool_or(("t1"."event" = 'sample read'))`);
  });

  it("orders argMax by non-NULL first, then time", () => {
    expect(compiled(bookshopQuery("wishlistsBy")).sql).toContain(
      `last_value(json_as_text("t1"."properties", 'format') ORDER BY (json_as_text("t1"."properties", 'format') IS NOT NULL) ASC, "t1"."timestamp" ASC NULLS FIRST, "t1"."uuid" ASC NULLS FIRST, json_as_text("t1"."properties", 'format') ASC NULLS FIRST)`,
    );
  });
});
