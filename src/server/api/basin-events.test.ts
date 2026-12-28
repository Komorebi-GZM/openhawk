import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  eventQuery,
  issueQuery,
  eventTime,
  eventProperties,
  MAX_ISSUE_PROPERTIES,
} from "./basin-events.ts";
import { sessionQuery } from "./recording-page.ts";

const md5 = (value: string) => createHash("md5").update(value).digest("hex");
const uuid = "00000000-0000-4000-8000-000000000123";
const stamp = "2026-12-12T08:00:00.123456Z";
const after = "2026-12-12T00:00:00Z";
const before = "2026-12-13T00:00:00Z";
const query = (sql: string) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("md5", (value) => md5(String(value)));
    db.exec(
      "CREATE TABLE events(uuid,event,distinct_id,properties,timestamp,fingerprint,session_id,received_at)",
    );
    for (const [session, name] of [
      ["one", "login"],
      ["one", "O'Reilly"],
      ["two", "login"],
      ["three", "other"],
    ] as const) {
      db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?,?)").run(
        uuid,
        name,
        session,
        "{}",
        stamp,
        null,
        session,
        stamp,
      );
    }
    return db
      .prepare(
        sql.replaceAll(
          /CAST\('(?<instant>[\dT:.Z-]+)' AS TIMESTAMP\)/gu,
          "'$<instant>'",
        ),
      )
      .all();
  } finally {
    db.close();
  }
};
const selection = {
  eventsFrom: after,
  eventsTo: null,
  now: before,
  events: ["login", "O'Reilly", "login", null],
  operand: "AND",
} as const;
it("requires every unique name for AND and treats null as any event for OR", () => {
  expect(query(sessionQuery(selection))).toEqual([{ session_id: "one" }]);
  expect(query(sessionQuery({ ...selection, operand: "OR" }))).toHaveLength(3);
  expect(query(sessionQuery({ ...selection, events: [null] }))).toHaveLength(3);
  expect(query(sessionQuery({ ...selection, events: ["absent"] }))).toEqual([]);
});
const page = {
  projectId: 1,
  before,
  after,
  event: null,
  distinctId: null,
  personPk: null,
  personUuid: null,
  includePerson: false,
  limit: 10,
  offset: 0,
};
it("reads events that share a time and uuid, and restricts the event and distinct ID", () => {
  expect(query(eventQuery(page))).toHaveLength(4);
  expect(query(eventQuery({ ...page, distinctId: "one" }))).toHaveLength(2);
  expect(query(eventQuery({ ...page, event: "O'Reilly" }))).toHaveLength(1);
});
it("preserves microseconds and normalizes timezone offsets", () => {
  expect(eventTime("2026-12-12 03:00:00.123456-05:00")).toBe(
    stamp.slice(0, -1),
  );
  expect(eventTime(null)).toBeNull();
});
it.effect.each([null, "null", "[]", "{"])(
  "rejects malformed properties %s",
  (bad) =>
    Effect.gen(function* test() {
      expect(yield* Effect.flip(eventProperties(bad))).toMatchObject({
        status: 503,
      });
    }),
);
it("uses only visible exceptions for titles and counts and scopes the fingerprint", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE events(fingerprint,properties,timestamp,received_at,request_index,uuid,event)",
    );
    const add = db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?)");
    add.run("key", "first", stamp, 1, 0, uuid, "$exception");
    add.run("key", "late backfill", after, 2, 0, "later", "$exception");
    add.run("key", "other", before, 0, 0, uuid, "click");
    add.run("other", "other", before, 0, 0, uuid, "$exception");
    expect(db.prepare(issueQuery({}, "key")).all()).toEqual([
      {
        fingerprint: "key",
        properties: "first",
        occurrences: 2,
      },
    ]);
  } finally {
    db.close();
  }
});
it("leaves oversized exception properties out of issue stats", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE events(fingerprint,properties,timestamp,received_at,request_index,uuid,event)",
    );
    const add = db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?)");
    add.run(
      "small",
      "x".repeat(MAX_ISSUE_PROPERTIES),
      stamp,
      0,
      0,
      uuid,
      "$exception",
    );
    add.run(
      "big",
      "x".repeat(MAX_ISSUE_PROPERTIES + 1),
      stamp,
      0,
      0,
      uuid,
      "$exception",
    );
    const rows = db.prepare(issueQuery({})).all();
    const properties = new Map(
      rows.map((row) => [row["fingerprint"], row["properties"]]),
    );
    expect(properties.get("small")).toHaveLength(MAX_ISSUE_PROPERTIES);
    expect(properties.get("big")).toBeNull();
    expect(properties.size).toBe(2);
  } finally {
    db.close();
  }
});
