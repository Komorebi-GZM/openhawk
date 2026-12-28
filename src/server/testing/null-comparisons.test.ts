import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const record = (
  index: number,
  event: string,
  distinctId: string,
  properties: Readonly<Record<string, unknown>>,
): StreamRecord => ({
  project_id: STAND_IN_PROJECT,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event,
  distinct_id: distinctId,
  properties: JSON.stringify(properties),
  timestamp: "2026-12-15T11:00:00.000000Z",
  received_at: "2026-12-15T11:00:00.000000Z",
  kind: "event",
  session_id: null,
  request_index: 0,
});

const LISTS = [
  record(1, "with", "d1", { list: [1, 2] }),
  record(2, "without", "d1", {}),
];

const NAMES = [
  record(1, "example", "matching", { name: "match" }),
  record(2, "example", "other", { name: "other" }),
  record(3, "example", "missing", {}),
];

const bits = (rows: readonly (readonly unknown[])[]) =>
  rows
    .map((row) =>
      row.map((cell) => (typeof cell === "boolean" ? Number(cell) : cell)),
    )
    .toSorted((left, right) => String(left[0]).localeCompare(String(right[0])));

const rowsOf = (query: string, records: readonly StreamRecord[]) =>
  runOnStandIn(query, records).pipe(Effect.map(({ rows }) => bits(rows)));

describe("comparisons with a missing value", () => {
  it.effect.each([
    [
      "=",
      [
        ["with", 0],
        ["without", null],
      ],
    ],
    [
      "!=",
      [
        ["with", 1],
        ["without", null],
      ],
    ],
  ] as const)("a CTE property column %s 'x' is NULL", ([op, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `WITH t AS (SELECT event, properties.list AS list FROM events) SELECT event, list ${op} 'x' FROM t`,
        LISTS,
      );
      expect(rows).toEqual(expected);
    }),
  );

  it.effect("a CTE property column != 'match' drops rows without it", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "WITH names AS (SELECT distinct_id, properties.name AS value FROM events) SELECT distinct_id FROM names WHERE value != 'match'",
        NAMES,
      );
      expect(rows).toEqual([["other"]]);
    }),
  );

  it.effect.each([
    [
      "=",
      [
        ["with", 0],
        ["without", 0],
      ],
    ],
    [
      "!=",
      [
        ["with", 1],
        ["without", 1],
      ],
    ],
  ] as const)("a property read on events %s 'x' is 0 or 1", ([op, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT event, properties.list ${op} 'x' FROM events`,
        LISTS,
      );
      expect(rows).toEqual(expected);
    }),
  );

  it.effect.each([
    ["select a = b from (select null as a, 2 as b)", 0],
    ["select a != b from (select null as a, 2 as b)", 1],
    ["select a = b from (select null as a, null as b)", 1],
    ["select a < b from (select null as a, 2 as b)", 0],
    ["select null = b from (select 2 as b)", 0],
    ["select a != 2 from (select null as a)", 1],
  ] as const)("%s is %s", ([query, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(query, []);
      expect(rows).toEqual([[expected]]);
    }),
  );
});
