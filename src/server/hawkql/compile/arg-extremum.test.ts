import { DatabaseSync } from "node:sqlite";

import { beforeAll, describe, expect, it } from "@effect/vitest";

import { loadParser } from "../../../cloud/sql/check-query.ts";
import {
  dataFusionForSqlite,
  registerDataFusion,
} from "../../testing/datafusion-sqlite.ts";
import { jsonAsText } from "../../testing/issue-archive.ts";
import { hawkqlSyntax } from "../../testing/sql-archive.ts";
import { sqlOf } from "./testing.ts";

beforeAll(() => loadParser());

const answer = (
  query: string,
  rows: readonly (readonly [string, Readonly<Record<string, unknown>>])[],
) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("json_as_text", { varargs: true }, jsonAsText);
    registerDataFusion(db);
    db.exec(
      "CREATE TABLE openhawk_scoped_events(project_id INTEGER, uuid TEXT, properties TEXT, timestamp TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO openhawk_scoped_events VALUES (7, ?, ?, '2026-12-15T11:00:00.000000Z')",
    );
    for (const [uuid, properties] of rows) {
      insert.run(uuid, JSON.stringify(properties));
    }
    return db
      .prepare(dataFusionForSqlite(hawkqlSyntax(sqlOf(query))))
      .all()
      .map((row) => row["c0"]);
  } finally {
    db.close();
  }
};

describe.each(["argMax", "argMin"])("%s", (name) => {
  const query = `select ${name}(properties.x, toFloat(properties.y)) from events`;

  it("skips a row whose ordering value is NULL, as ClickHouse does", () => {
    expect(
      answer(query, [
        ["1", { x: "d" }],
        ["2", { y: 3 }],
      ]),
    ).toEqual([null]);
  });

  it("answers the value of the extreme row that has both", () => {
    expect(
      answer(query, [
        ["1", { x: "d" }],
        ["2", { x: "a", y: 1 }],
        ["3", { x: "b", y: 2 }],
        ["4", { y: 3 }],
      ]),
    ).toEqual([name === "argMax" ? "b" : "a"]);
  });

  it.each(["2.0", "1", "'a'"])("answers a value for the constant %s", (by) => {
    const constant = `select ${name}(properties.x, ${by}) from events`;
    expect(answer(constant, [["1", { x: "a" }]])).toEqual(["a"]);
    expect(sqlOf(constant)).not.toContain(`${by} ASC`);
    expect(sqlOf(constant)).not.toContain(`${by} DESC`);
  });
});
