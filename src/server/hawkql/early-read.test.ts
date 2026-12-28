import { describe, expect, it } from "@effect/vitest";

import { scopedAs, scopedIn } from "../storage/basin-scope.ts";
import { compiled } from "./compile/testing.ts";
import { R2_SQL } from "./engines/r2-sql.ts";

const FENCE = {
  floor: "2026-01-01T00:00:00.000000Z",
  expired: null,
  days: 365,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};

const scoped = (text: string) => {
  const { sql, early } = compiled(text);
  return scopedAs("openhawk_scoped_events")(7, [FENCE], sql, {
    personKeys: [],
    early,
  });
};

describe("reading property values early", () => {
  it("keeps the compiled SQL, which is the result cache's key", () => {
    const host = compiled(
      "select count() from events where properties.$host = 'a'",
    );
    const browser = compiled(
      "select count() from events where properties.$browser = 'a'",
    );
    expect(host.sql).toContain(`json_as_text("t1"."properties", '$host')`);
    expect(host.sql).not.toBe(browser.sql);
    expect(host.early?.sql).toBe(browser.early?.sql);
  });

  it("reads each value once, by its own accessor", () => {
    expect(
      compiled(
        "select properties.x, properties.x = 'a', JSONHas(properties, 'x') from events",
      ).early?.values,
    ).toEqual([
      "json_as_text(properties, 'x')",
      "json_contains(properties, 'x')",
    ]);
  });

  it.each([
    "select properties from events",
    "select properties, properties.x from events",
    "select p.x from (select properties as p from events)",
    "select arrayJoin(JSONExtractArrayRaw(properties, 'items')) from events",
  ])("leaves a query that needs all of properties alone: %s", (text) => {
    expect(compiled(text).early).toBeUndefined();
  });

  it("leaves a query without properties alone", () => {
    expect(compiled("select event from events").early).toBeUndefined();
  });

  it.each([
    [5, 5],
    [6, undefined],
  ])("reads up to five values early: %s", (count, read) => {
    const values = Array.from(
      { length: count },
      (_unused, index) => `properties.p${index}`,
    );
    expect(
      compiled(`select ${values.join(", ")} from events`).early?.values.length,
    ).toBe(read);
  });

  it("doesn't mistake text for a read", () => {
    const text = `json_as_text("t1"."properties", 'x')`;
    const { early } = compiled(
      `select properties.y from events where event = '${text.replaceAll("'", String.raw`\'`)}'`,
    );
    expect(early?.values).toEqual(["json_as_text(properties, 'y')"]);
    expect(early?.sql).toContain(text.replaceAll("'", "''"));
  });

  it("quotes a hostile key as a literal", () => {
    const { early } = compiled(
      "select properties.`x') AS y, (select 1` from events",
    );
    expect(early?.values).toEqual([
      "json_as_text(properties, 'x'') AS y, (select 1')",
    ]);
  });

  it("drops the whole value before the duplicates are ranked", () => {
    const sql = scoped("select properties.x from events");
    expect(sql).toContain(
      "json_as_text(properties, 'x') AS openhawk_value_1, timestamp",
    );
    expect(sql).not.toContain("distinct_id, properties");
  });

  it("falls back to the whole value over the size limit", () => {
    const { sql, early } = compiled("select properties.x from events");
    const values = Array.from(
      { length: 10_000 },
      (_unused, index) =>
        `json_as_text(properties, '${"k".repeat(100)}${index}')`,
    );
    const read = (form?: typeof early) =>
      scopedAs("openhawk_scoped_events")(7, [FENCE], sql, { early: form });
    expect(read(early && { ...early, values })).toBe(read());
  });

  it("doesn't make a query fit that is too long today", () => {
    const { sql, early } = compiled("select properties.x from events");
    const long = `${sql} -- ${"k".repeat(1_000_000)}`;
    const read = (form?: typeof early) =>
      scopedAs("openhawk_scoped_events")(7, [FENCE], long, { early: form });
    expect(() => read()).toThrow("Scoped SQL exceeds Basin limit");
    expect(() => read(early)).toThrow("Scoped SQL exceeds Basin limit");
  });

  it("leaves an engine that gains nothing on today's SQL", () => {
    const { sql, early } = compiled("select properties.x from events");
    const read = (form?: typeof early) =>
      scopedIn({ ...R2_SQL, readsEarly: false })("openhawk_scoped_events")(
        7,
        [FENCE],
        sql,
        { early: form },
      );
    expect(read(early)).toBe(read());
  });
});
