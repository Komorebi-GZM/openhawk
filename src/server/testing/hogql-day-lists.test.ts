import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [
  record(1, {}, { timestamp: "2026-12-15T11:00:00.000000Z" }),
  record(2, {}, { timestamp: "2026-12-16T00:00:00.000000Z" }),
];

const answers = (query: string) =>
  Effect.gen(function* readBoth() {
    const lake = yield* runOnStandIn(query, EVENTS);
    const store = yield* runInMemory(query, EVENTS);
    return [lake.rows, store.rows];
  });

describe("a day in a list of times, on UTC", () => {
  it.effect.each([
    [
      "in (toDateTime('2026-12-15 13:00:00'), toDateTime('2026-12-17 10:00:00'))",
      1,
    ],
    [
      "in (toDateTime('2026-12-15 13:00:00'), toDateTime('2026-12-16 10:00:00'))",
      2,
    ],
    ["not in (toDateTime('2026-12-15 13:00:00'))", 1],
    ["in (toDateTime('2026-12-14 23:59:59'))", 0],
    ["in (toDateTime('2026-12-15 05:00:00', 'Asia/Kolkata'))", 1],
    ["in (timestamp)", 2],
    ["in (toDate('2026-12-15'))", 1],
    ["= toDateTime('2026-12-15 13:00:00')", 0],
  ] as const)("toDate(timestamp) %s", ([test, count]) =>
    Effect.gen(function* () {
      expect(
        yield* answers(
          `select count() from events where toDate(timestamp) ${test}`,
        ),
      ).toEqual([[[count]], [[count]]]);
    }),
  );
});
