import { DatabaseSync } from "node:sqlite";

import { expect, it } from "@effect/vitest";

import { jsonAsText } from "../../testing/issue-archive.ts";
import { registerJson } from "../../testing/json-sqlite.ts";
import { ENV, sqlOf } from "./testing.ts";

const groupsOf = (rows: readonly (readonly [string, object])[]) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("json_as_text", { varargs: true }, jsonAsText);
    registerJson(db);
    db.exec(
      "CREATE TABLE openhawk_scoped_events(project_id INTEGER, uuid TEXT, properties TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO openhawk_scoped_events VALUES (7, ?, ?)",
    );
    for (const [uuid, properties] of rows) {
      insert.run(uuid, JSON.stringify(properties));
    }
    return db
      .prepare(sqlOf("select $group_0 from events order by uuid"))
      .all()
      .map((row) => row["c0"]);
  } finally {
    db.close();
  }
};

it("reads a group as the event-list API does: not on personless events", () => {
  expect(
    groupsOf([
      ["1", { $groups: { organization: "acme" } }],
      [
        "2",
        { $groups: { organization: "acme" }, $process_person_profile: false },
      ],
      [
        "3",
        {
          $group_0: "stored",
          $groups: { organization: "acme" },
          $process_person_profile: false,
        },
      ],
      ["4", { $group_0: "stored", $groups: { organization: "acme" } }],
    ]),
  ).toEqual(["acme", "", "stored", "acme"]);
});

it("reads each event's group slot with the type the slot had when the event arrived", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("json_as_text", { varargs: true }, jsonAsText);
    registerJson(db);
    db.exec(
      "CREATE TABLE openhawk_scoped_events(project_id INTEGER, uuid TEXT, properties TEXT, received_at TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO openhawk_scoped_events VALUES (7, ?, ?, ?)",
    );
    const groups = { $groups: { organization: "acme", company: "initech" } };
    for (const [uuid, receivedAt] of [
      ["1", "2026-12-01T00:00:00.000000Z"],
      ["2", "2026-12-10T00:00:00.000000Z"],
      ["3", "2026-12-12T00:00:00.000000Z"],
    ] as const) {
      insert.run(uuid, JSON.stringify(groups), receivedAt);
    }
    const sql = sqlOf(
      "select $group_0, properties.$group_0 from events order by uuid",
      {
        layout: {
          ...ENV.layout,
          groupReassignments: [
            {
              index: 0,
              from: "company",
              to: "organization",
              at: "2026-12-10T00:00:00.000000Z",
            },
          ],
        },
      },
    ).replaceAll(/CAST\('(?<at>[^']+)' AS TIMESTAMP\)/gu, "'$<at>'");
    expect(
      db
        .prepare(sql)
        .all()
        .map((row) => [row["c0"], row["c1"]]),
    ).toEqual([
      ["initech", "initech"],
      ["acme", "acme"],
      ["acme", "acme"],
    ]);
  } finally {
    db.close();
  }
});
