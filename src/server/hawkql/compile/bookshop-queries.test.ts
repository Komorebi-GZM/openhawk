import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { r2SqlRejection } from "../../../cloud/lake/reads/r2-sql-rules.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { bookshopQueries, queryLabel } from "../testing/bookshop-queries.ts";
import { compiled } from "./testing.ts";

beforeAll(() => loadParser());

describe("a bookshop's queries at the user tier", () => {
  it.each(
    bookshopQueries().map((item) => [queryLabel(item), item.query] as const),
  )(
    "%s compiles and passes the lake check and R2 SQL's limits",
    (_label, query) => {
      const result = compiled(query);
      expect(checkLakeQuery(result.sql, "compiled")).toBeUndefined();
      expect(r2SqlRejection(result.sql)).toBeUndefined();
      expect(result.limit).toBeLessThanOrEqual(50_000);
    },
  );
});
