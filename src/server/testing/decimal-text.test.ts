import { DatabaseSync } from "node:sqlite";

import { expect, it } from "@effect/vitest";

import {
  dataFusionForSqlite,
  registerDataFusion,
} from "./datafusion-sqlite.ts";

it.each([
  ["9e999", "inf"],
  ["-9e999", "-inf"],
  ["-0.0", "-0.0"],
  ["0.0", "0.0"],
  ["0.0 / -1.0", "-0.0"],
  ["0.0000015", "1.5e-6"],
  ["-0.000009999", "-9.999e-6"],
  ["0.00001", "0.00001"],
  ["0.000123", "0.000123"],
  ["9999999999999998.0", "9999999999999998.0"],
  ["1e16", "1e16"],
  ["-1.25e20", "-1.25e20"],
  ["4", "4"],
  ["NULL", null],
])("the test archive writes %s as R2 SQL does", (value, text) => {
  const db = new DatabaseSync(":memory:");
  try {
    registerDataFusion(db);
    const sql = `SELECT CAST(x AS VARCHAR) AS text FROM (SELECT ${value} AS x LIMIT 1)`;
    expect(db.prepare(dataFusionForSqlite(sql)).get()?.["text"]).toBe(text);
  } finally {
    db.close();
  }
});
