import { describe, expect, it } from "@effect/vitest";

import { scopedAs } from "../storage/basin-scope.ts";
import { compiled } from "./compile/testing.ts";

const FENCE = {
  floor: "2026-01-01T00:00:00.000000Z",
  expired: null,
  days: 365,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};
const BUILD = {
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  batch: 0,
  rows: 2,
  checksum: 3,
};

const scoped = scopedAs("openhawk_scoped_events");

const columnsOf = (sql: string) => {
  const names = [
    ...sql.matchAll(/ THEN (?<name>\w+) ELSE \k<name> END AS \k<name>\b/gu),
  ];
  return names.map(({ groups }) => groups?.["name"]);
};

describe("the events a query reads", () => {
  it.each([
    ["without a published people table", undefined],
    ["with a published people table", BUILD],
  ])("come after the rows it can't see are gone, %s", (_name, build) => {
    const { sql, early, physicalColumns } = compiled(
      "select event, uuid, distinct_id, person_id, timestamp, $session_id, properties.x from events",
    );
    const read = (form?: typeof early) =>
      scoped(7, [FENCE], sql, { personKeys: [], build, early: form });
    expect(columnsOf(read())).toEqual(
      expect.arrayContaining([...physicalColumns]),
    );
    expect(columnsOf(read(early))).toContain("openhawk_value_1");
  });

  it("are filtered by name twice, unless the SQL gets too long", () => {
    const sql = "select count(*) from openhawk_scoped_events";
    const read = (events?: readonly string[]) =>
      scoped(7, [FENCE], sql, {
        range: events === undefined ? {} : { events },
      });
    expect(read(["signup", "it's"])).toContain("event IN ('signup','it''s')");
    expect(read(["k".repeat(1_000_000)])).toBe(read());
  });
});
