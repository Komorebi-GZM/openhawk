import { beforeAll, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { r2SqlRejection } from "../../cloud/lake/reads/r2-sql-rules.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { samePolicy, scopedEvents } from "./basin-reader.ts";
import { DELTA_FENCE_LIMIT } from "./identity-log.ts";

const floor = "2026-01-01T00:00:00.000000Z";
const policy = {
  floor,
  days: 30,
  expired: null,
  incarnation: "v1",
  distinct_id: "A'lice",
  cutoff: "2026-01-02T00:00:00.000000Z",
};
beforeAll(() => loadParser());
it("scopes the project before ranking and merges an existing CTE", () => {
  const q = "with report as (select * from events) select count(*) from report";
  expect(checkLakeQuery(q)).toBeUndefined();
  const sql = scopedEvents(7, [policy], q);
  expect(sql).toContain(
    "FROM openhawk.events_v1 WHERE project_id = 7 AND kind = 'event'",
  );
  expect(sql).toContain("distinct_id = 'A''lice'");
  expect(sql).toContain(
    "PARTITION BY project_id, uuid, event, CAST(timestamp AS DATE)",
  );
  expect(sql).toContain(",  report as");
});
it.each([
  "select * from openhawk.events",
  "select * from openhawk.events_v1",
  "select * from events_v1",
  "with events as (select 1) select * from events",
  "select * from events; select * from events",
])("refuses unsafe source %s", (q) => {
  expect(checkLakeQuery(q)).toBeDefined();
});
it("refuses unavailable or oversized policy", () => {
  for (const state of [
    [],
    Array.from({ length: 20_001 }, (_unused, at) => ({
      ...policy,
      distinct_id: `erased-user-${at}@a-rather-long-example-domain.com`,
    })),
    [{ ...policy, cutoff: null }],
    [{ ...policy, distinct_id: "a".repeat(1_000_000) }],
  ]) {
    expect(() => scopedEvents(1, state, "select * from events")).toThrow();
  }
});
it("fits every deletion that can wait for an identity build in one query", () => {
  const waiting = Array.from({ length: DELTA_FENCE_LIMIT }, () => ({
    ...policy,
    distinct_id: crypto.randomUUID(),
  }));
  const sql = scopedEvents(1, waiting, "select * from events");
  expect(r2SqlRejection(sql)).toBeUndefined();
  for (const { distinct_id } of waiting) {
    expect(sql).toContain(`'${distinct_id}'`);
  }
});
it("refuses changed cutoffs and project lifecycle during a read", () => {
  for (const delta of [
    { incarnation: "v2" },
    { days: 1 },
    { expired: floor },
    { cutoff: floor },
    { distinct_id: "Bob" },
  ]) {
    expect(samePolicy([policy], [{ ...policy, ...delta }])).toBe(false);
  }
  expect(samePolicy([policy], [])).toBe(false);
  expect(
    samePolicy([{ ...policy, expired: floor }], [{ ...policy, expired: null }]),
  ).toBe(false);
  expect(samePolicy([policy], [{ ...policy, floor: policy.cutoff }])).toBe(
    true,
  );
});

it("preserves existing identity and erasure comparisons for historical C1 text", () => {
  const id = "A'lice\u0085";
  const sql = scopedEvents(
    7,
    [{ ...policy, distinct_id: id }],
    "select person_key from events",
    { personKeys: [{ distinctId: id, key: "old-person", retired: [] }] },
  );
  expect(sql).toContain("distinct_id = 'A''lice\u0085'");
  expect(sql).toContain("WHEN 'A''lice\u0085' THEN 'old-person'");
  expect(sql).not.toContain("\uFFFD");
});
