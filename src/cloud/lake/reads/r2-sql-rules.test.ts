import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";

import {
  r2Timestamp,
  typedTimeLiterals,
} from "../../../server/testing/basin-scan-budget.ts";
import { balancedOr } from "../lake-sql.ts";
import { normalizeLakeTimestamp } from "../lake-timestamp.ts";
import { r2SqlRejection } from "./r2-sql-rules.ts";

const chain = (terms: number) =>
  `SELECT uuid FROM openhawk.events WHERE project_id = 1 AND NOT (${Array.from(
    { length: terms },
    (_unused, index) => `(uuid = 'u${index}' AND event = 'e' AND seq <= 1)`,
  ).join(" OR ")}) LIMIT 1`;

const union = (count: number) =>
  Array.from(
    { length: count + 1 },
    (_unused, index) => `(SELECT ${index} AS k)`,
  ).join(" UNION ALL ");

describe("R2 SQL's boolean depth limit", () => {
  it("counts unparenthesized chains toward the depth limit", () => {
    expect(r2SqlRejection(chain(65))).toBeUndefined();
    expect(r2SqlRejection(chain(66))).toBe(
      "query expression too deep: query boolean_operators 65 exceeds the limit of 64; rewrite the query with fewer nested expressions or set operations",
    );
    expect(r2SqlRejection(chain(520))).toContain("exceeds the limit of 64");
  });

  it("accepts 2,000 terms nested as a balanced tree", () => {
    const terms = Array.from(
      { length: 2000 },
      (_unused, index) => `(uuid = 'u${index}' AND seq <= 1)`,
    );
    expect(
      r2SqlRejection(`SELECT uuid FROM events WHERE ${terms.join(" OR ")}`),
    ).toContain("exceeds the limit of 64");
    expect(
      r2SqlRejection(`SELECT uuid FROM events WHERE ${balancedOr(terms)}`),
    ).toBeUndefined();
  });

  it.each([
    ["SELECT * FROM (VALUES (1)) t", "VALUES clause is not supported"],
    ["SELECT DISTINCT ON (uuid) uuid FROM events", "DISTINCT ON"],
    ["SELECT uuid FROM events LIMIT 0", "LIMIT must be from 1 to 10000."],
    ["SELECT uuid FROM events LIMIT 10001", "LIMIT must be from 1 to 10000."],
  ])("refuses %s", (query, reason) => {
    expect(r2SqlRejection(query)).toContain(reason);
  });

  it("refuses 65 set operations", () => {
    expect(r2SqlRejection(union(64))).toBeUndefined();
    expect(r2SqlRejection(union(65))).toBe(
      "query expression too deep: query set_operations 65 exceeds the limit of 64",
    );
    expect(
      r2SqlRejection(`SELECT '${" UNION".repeat(70)}' AS text FROM events`),
    ).toBeUndefined();
  });

  it("ignores operators and VALUES inside quotes", () => {
    expect(
      r2SqlRejection("SELECT 'values' AS v FROM events LIMIT 10000"),
    ).toBeUndefined();
    expect(
      r2SqlRejection(`SELECT '${" OR x".repeat(100)}' AS text FROM events`),
    ).toBeUndefined();
  });
});

describe("R2 SQL's typed timestamps", () => {
  it("writes every instant with six fractional digits", () => {
    expect(r2Timestamp("2026-12-09T23:59:59Z")).toBe(
      "2026-12-09T23:59:59.000000Z",
    );
    expect(r2Timestamp("2026-12-09 12:00:07.123456")).toBe(
      "2026-12-09T12:00:07.123000Z",
    );
    expect(normalizeLakeTimestamp("2026-12-10T00:00:00.000000Z")).toBe(
      "2026-12-10T00:00:00.000Z",
    );
  });

  it("compares bound constants as instants, so midnight stays on its own side", () => {
    expect(
      typedTimeLiterals(
        "WHERE timestamp >= '2026-12-09T00:00:00Z' AND timestamp < '2026-12-10' AND uuid = 'x'",
      ),
    ).toBe(
      "WHERE timestamp >= '2026-12-09T00:00:00.000000Z' AND timestamp < '2026-12-10T00:00:00.000000Z' AND uuid = 'x'",
    );
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (at TEXT)");
    for (const at of [
      "2026-12-08T23:59:59Z",
      "2026-12-09T00:00:00Z",
      "2026-12-09T23:59:59Z",
      "2026-12-10T00:00:00Z",
    ]) {
      db.prepare("INSERT INTO t VALUES (?)").run(r2Timestamp(at));
    }
    const inside = db
      .prepare(
        typedTimeLiterals(
          "SELECT at FROM t WHERE at >= '2026-12-09T00:00:00Z' AND at < '2026-12-10' ORDER BY at",
        ),
      )
      .all();
    expect(inside).toEqual([
      { at: "2026-12-09T00:00:00.000000Z" },
      { at: "2026-12-09T23:59:59.000000Z" },
    ]);
  });
});
