import { beforeAll, describe, expect, it } from "@effect/vitest";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { QueryRows } from "../storage/event-query.ts";
import { compiled } from "./compile/testing.ts";
import { R2_SQL } from "./engines/r2-sql.ts";
import { lakeProblem, projectProblem, shapedRows } from "./execute.ts";

beforeAll(() => loadParser());

const PROJECT = 7;

const rows = (count: number): QueryRows["rows"] =>
  Array.from({ length: count }, (_unused, index) => ({
    c0: `e${index}`,
    _p0: PROJECT,
    _p1: PROJECT,
    _n: 1,
  }));

const read = (count: number): QueryRows => ({
  columns: ["c0", "_p0", "_p1", "_n"],
  types: ["string", "number", "number", "number"],
  rows: rows(count),
});

describe("the project check", () => {
  const query = compiled("select event as e from events");

  it("passes zero rows sent without a schema", () => {
    expect(
      projectProblem(PROJECT, query, { columns: [], types: [], rows: [] }),
    ).toBeUndefined();
  });

  it("still refuses rows missing the hidden columns or naming another project", () => {
    expect(
      projectProblem(PROJECT, query, {
        columns: ["c0"],
        types: ["string"],
        rows: [{ c0: "e" }],
      }),
    ).toBe("missing");
    expect(projectProblem(PROJECT + 1, query, read(1))).toBe("foreign");
    expect(projectProblem(PROJECT, query, read(1))).toBeUndefined();
  });
});

describe("the lake check", () => {
  const query = compiled(
    "select properties.plan, count() from events where event in (select event from events where timestamp > '2026-12-01') and timestamp > '2026-12-10' group by properties.plan",
  );
  const forms = {
    whole: query.sql,
    early: query.early?.sql,
    "per reference": query.perReference?.sql,
    "early per reference": query.perReference?.early?.sql,
  };

  it.each(Object.entries(forms))("reads the %s form", (_name, form) => {
    expect(form).toBeDefined();
    expect(
      lakeProblem(query, {
        ...R2_SQL,
        check: (sql) => (sql === form ? "refused" : undefined),
      }),
    ).toBe("refused");
    expect(lakeProblem(query, R2_SQL)).toBeUndefined();
  });
});

describe("the row probe at Basin's cap", () => {
  const capped = compiled("select event as e from events", {
    defaultLimit: 10_000,
  });

  it("returns 10,000 rows and marks a full page as truncated", () => {
    const shaped = shapedRows(capped, read(10_000), R2_SQL);
    expect(shaped.results).toHaveLength(10_000);
    expect(shaped).toMatchObject({ truncated: true });
  });

  it("doesn't mark a short page", () => {
    expect(shapedRows(capped, read(9999), R2_SQL)).toMatchObject({
      truncated: false,
    });
  });

  it("keeps the exact N+1 probe below the cap", () => {
    const below = compiled("select event as e from events", {
      defaultLimit: 9999,
    });
    expect(shapedRows(below, read(9999), R2_SQL).truncated).toBe(false);
    expect(shapedRows(below, read(10_000), R2_SQL)).toMatchObject({
      truncated: true,
    });
    expect(shapedRows(below, read(10_000), R2_SQL).results).toHaveLength(9999);
  });
});
