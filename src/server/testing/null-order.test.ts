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

const NUMBERED = [
  record(1, "one", "d1", { rank: "1" }),
  record(2, "none", "d1", {}),
  record(3, "two", "d1", { rank: "2" }),
];

const TOP_N = [
  record(1, "action_a", "one", { tool: "action_a" }),
  record(2, "action_a", "one", { tool: "action_a" }),
  record(3, "action_b", "one", { tool: "action_b" }),
  record(4, "action_b", "two", { tool: "action_b" }),
];

const NULLED_SOURCE =
  "SELECT event, count() AS calls, uniqExact(distinct_id) AS people FROM (SELECT if(event = 'action_a', NULL, event) AS event, distinct_id FROM events) AS source GROUP BY event HAVING calls > 0";

const rowsOf = (query: string, records: readonly StreamRecord[]) =>
  runOnStandIn(query, records).pipe(Effect.map(({ rows }) => rows));

describe("ORDER BY puts NULLs where PostHog does", () => {
  it.effect.each([
    ["ASC", ["1", "2", null]],
    ["DESC", ["2", "1", null]],
    ["ASC NULLS FIRST", [null, "1", "2"]],
    ["DESC NULLS FIRST", [null, "2", "1"]],
    ["DESC NULLS LAST", ["2", "1", null]],
  ] as const)("ORDER BY rank %s", ([order, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT properties.rank AS rank FROM events ORDER BY rank ${order}`,
        NUMBERED,
      );
      expect(rows.map(([rank]) => rank)).toEqual(expected);
    }),
  );

  it.effect("a window ORDER BY rank DESC numbers the NULL row last", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT event, row_number() OVER (ORDER BY properties.rank DESC) AS place FROM events ORDER BY place",
        NUMBERED,
      );
      expect(rows).toEqual([
        ["two", 1],
        ["one", 2],
        ["none", 3],
      ]);
    }),
  );

  it.effect.each([
    ["calls DESC, event LIMIT 1", [["action_b", 2, 2]]],
    [
      "people DESC, event LIMIT 2",
      [
        ["action_b", 2, 2],
        [null, 2, 1],
      ],
    ],
  ] as const)("a NULL event group sorts after names: %s", ([order, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(`${NULLED_SOURCE} ORDER BY ${order}`, TOP_N);
      expect(rows).toEqual(expected);
    }),
  );
});
