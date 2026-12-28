import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { at } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const NEW_YORK = { env: { timezone: "America/New_York" } };

describe("days added to a time keep the zone's clock, as in ClickHouse 26.9", () => {
  it.effect.each([
    ["2026-03-07T07:30:00.5", "+ INTERVAL 1 DAY", "2026-03-08T06:30:00.5"],
    ["2026-03-07T17:00:00.0", "+ INTERVAL 1 DAY", "2026-03-08T16:00:00.0"],
    ["2026-03-09T06:30:00.0", "- INTERVAL 1 DAY", "2026-03-08T06:30:00.0"],
    ["2026-10-31T05:30:00.0", "+ INTERVAL 1 DAY", "2026-11-01T05:30:00.0"],
    ["2026-11-01T05:30:00.0", "+ INTERVAL 1 DAY", "2026-11-02T06:30:00.0"],
    ["2026-11-01T06:30:00.0", "+ INTERVAL 1 DAY", "2026-11-02T06:30:00.0"],
    ["2026-11-02T06:30:00.0", "- INTERVAL 1 DAY", "2026-11-01T05:30:00.0"],
    ["2026-10-31T05:30:00.0", "+ INTERVAL 1 WEEK", "2026-11-07T06:30:00.0"],
    ["2026-02-08T07:30:00.0", "+ INTERVAL 1 MONTH", "2026-03-08T06:30:00.0"],
    ["2026-01-31T17:00:00.0", "+ INTERVAL 1 MONTH", "2026-02-28T17:00:00.0"],
    ["2026-03-31T03:30:00.0", "- INTERVAL 1 MONTH", "2026-03-01T04:30:00.0"],
    ["2026-01-31T17:00:00.0", "+ INTERVAL 1 QUARTER", "2026-04-30T16:00:00.0"],
    ["2026-11-01T06:30:00.0", "+ INTERVAL 1 YEAR", "2027-11-01T05:30:00.0"],
  ] as const)("%s %s is %s", ([time, shift, expected]) =>
    Effect.gen(function* () {
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          `select timestamp ${shift} from events`,
          [at(1, `${time}00000Z`)],
          NEW_YORK,
        );
        expect(rows).toEqual([[`${expected}00000000Z`]]);
      }
    }),
  );

  it.effect.each([
    ["2026-03-07T07:30:00.0", "2026-03-08", 1, "2026-03-08 01:30:00"],
    ["2026-03-31T03:30:00.0", "2026-03-31", 23, "2026-03-31 23:30:00"],
    ["2026-11-01T06:30:00.0", "2026-11-02", 1, "2026-11-02 01:30:00"],
  ] as const)(
    "a day after %s reads %s, hour %s, %s",
    ([time, day, hour, text]) =>
      Effect.gen(function* () {
        for (const run of [runOnStandIn, runInMemory]) {
          const { rows } = yield* run(
            "select toDate(timestamp + INTERVAL 1 DAY), toHour(timestamp + INTERVAL 1 DAY), toString(toDateTime(timestamp) + INTERVAL 1 DAY) from events",
            [at(1, `${time}00000Z`)],
            NEW_YORK,
          );
          expect(rows).toEqual([[day, hour, text]]);
        }
      }),
  );

  it.effect("filters and groups by the day after", () =>
    Effect.gen(function* () {
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          "select toDate(timestamp - INTERVAL 1 DAY) as day, count() from events where timestamp + INTERVAL 1 DAY >= toDateTime('2026-11-02 00:00:00') group by day",
          [
            at(1, "2026-11-01T03:59:59.000000Z"),
            at(2, "2026-11-01T04:00:00.000000Z"),
            at(3, "2026-11-02T04:59:59.000000Z"),
          ],
          NEW_YORK,
        );
        expect(rows).toEqual([["2026-10-31", 2]]);
      }
    }),
  );

  it.effect.each([
    [
      "select timestamp + INTERVAL 1 DAY as t, toHour(t), count() from events group by t order by t",
    ],
    [
      "select timestamp + INTERVAL 1 DAY as t, toHour(t), count() from events group by 1 order by toHour(t), t",
    ],
    [
      "select timestamp + INTERVAL 1 DAY as t, toHour(t), count() from events group by t having toHour(t) < 3 order by toDate(t), t",
    ],
    [
      "select t, toHour(t), n from (select timestamp + INTERVAL 1 DAY as t, count() as n from events group by t) order by t",
    ],
  ] as const)("reads the clock of a time it groups by: %s", ([query]) =>
    Effect.gen(function* () {
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          query,
          [
            at(1, "2026-10-31T05:30:00.000000Z"),
            at(2, "2026-11-01T05:30:00.000000Z"),
            at(3, "2026-11-01T06:30:00.000000Z"),
          ],
          NEW_YORK,
        );
        expect(rows).toEqual([
          ["2026-11-01T05:30:00.000000000Z", 1, 1],
          ["2026-11-02T06:30:00.000000000Z", 1, 2],
        ]);
      }
    }),
  );

  it.effect("sorts distinct times by their clock", () =>
    Effect.gen(function* () {
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          "select distinct timestamp + INTERVAL 1 DAY as t from events order by toHour(t) desc",
          [
            at(1, "2026-10-31T05:30:00.000000Z"),
            at(2, "2026-10-31T07:30:00.000000Z"),
            at(3, "2026-10-31T07:30:00.000000Z"),
          ],
          NEW_YORK,
        );
        expect(rows).toEqual([
          ["2026-11-01T08:30:00.000000000Z"],
          ["2026-11-01T05:30:00.000000000Z"],
        ]);
      }
    }),
  );
});
