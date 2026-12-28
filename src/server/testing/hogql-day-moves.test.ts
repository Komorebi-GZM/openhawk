import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { sqlOf } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { at } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const DAY = "toStartOfDay(timestamp)";

const answers = (
  query: string,
  times: readonly string[],
  env: { readonly timezone: string; readonly now?: string },
) =>
  Effect.gen(function* () {
    const events = times.map((time, index) => at(index + 1, `${time}.000000Z`));
    const standIn = yield* runOnStandIn(query, events, { env });
    const duckDb = yield* runInMemory(query, events, { env });
    expect(duckDb.rows).toEqual(standIn.rows);
    return standIn.rows;
  });

describe("an interval added to the start of a day keeps the zone's clock", () => {
  it.effect.each([
    [
      "America/New_York",
      [
        ["2026-03-07T17:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-03-08T05"],
        ["2026-03-08T16:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-03-09T04"],
        ["2026-11-01T16:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-11-02T05"],
        ["2026-11-02T04:30:00", `${DAY} - INTERVAL 1 DAY`, "2026-10-31T04"],
        ["2026-11-02T17:00:00", `${DAY} - INTERVAL 1 DAY`, "2026-11-01T04"],
        ["2026-03-10T03:30:00", `${DAY} - INTERVAL 1 WEEK`, "2026-03-02T05"],
        ["2026-01-31T17:00:00", `${DAY} + INTERVAL 1 MONTH`, "2026-02-28T05"],
        ["2026-03-31T17:00:00", `${DAY} - INTERVAL 1 MONTH`, "2026-02-28T05"],
        ["2026-07-04T17:00:00", `${DAY} - INTERVAL 5 YEAR`, "2021-07-04T04"],
        ["2026-11-01T16:00:00", `${DAY} + INTERVAL 5 HOUR`, "2026-11-01T09"],
        [
          "2026-10-31T16:00:00",
          `${DAY} + INTERVAL 1 DAY + INTERVAL 1 DAY`,
          "2026-11-02T05",
        ],
        [
          "2026-03-07T07:30:00",
          "toStartOfDay(timestamp + INTERVAL 1 DAY)",
          "2026-03-08T05",
        ],
        [
          "2026-11-02T04:30:00",
          "dateTrunc('day', timestamp - INTERVAL 1 DAY)",
          "2026-10-31T04",
        ],
        [
          "2026-12-10T12:00:00",
          "toStartOfDay(timestamp + INTERVAL 1 MONTH)",
          "2027-01-10T05",
        ],
      ],
    ],
    [
      "Europe/Berlin",
      [
        ["2026-03-28T12:00:00", `${DAY} + INTERVAL 2 DAY`, "2026-03-29T22"],
        ["2026-10-25T00:30:00", `${DAY} + INTERVAL 1 DAY`, "2026-10-25T23"],
        [
          "2026-10-24T23:30:00",
          "toStartOfDay(timestamp + INTERVAL 1 DAY)",
          "2026-10-25T23",
        ],
      ],
    ],
    [
      "America/Santiago",
      [
        ["2026-09-05T15:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-09-06T03"],
        ["2026-09-06T15:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-09-07T04"],
        ["2026-04-04T15:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-04-05T04"],
        [
          "2026-09-05T15:00:00",
          "toStartOfDay(timestamp + INTERVAL 1 DAY)",
          "2026-09-06T04",
        ],
      ],
    ],
    [
      "UTC",
      [["2026-03-08T16:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-03-09T00"]],
    ],
    [
      "Asia/Kolkata",
      [["2026-12-10T12:00:00", `${DAY} + INTERVAL 1 DAY`, "2026-12-10T18:30"]],
    ],
  ] as const)(
    "%s",
    ([timezone, cases]) =>
      Effect.gen(function* () {
        for (const [time, expression, expected] of cases) {
          const [row] = yield* answers(
            `select ${expression} from events`,
            [time],
            { timezone },
          );
          expect([time, expression, row]).toEqual([
            time,
            expression,
            [`${expected.padEnd(16, ":00")}:00.000000000Z`],
          ]);
        }
      }),
    30_000,
  );

  it.effect.each([
    ["2018-11-03T15:00:00", `${DAY} + INTERVAL 1 DAY`, "2018-11-04T02"],
    ["2018-11-04T15:00:00", `${DAY} + INTERVAL 1 DAY`, "2018-11-05T03"],
    [
      "2018-11-03T15:00:00",
      "toStartOfDay(timestamp + INTERVAL 1 DAY)",
      "2018-11-04T03",
    ],
    ["2018-02-18T02:30:00", `${DAY} + INTERVAL 1 DAY`, "2018-02-18T03"],
    ["2018-12-04T15:00:00", `${DAY} - INTERVAL 1 MONTH`, "2018-11-04T02"],
  ] as const)(
    "Sao Paulo, whose clocks changed at midnight: %s, %s is %s",
    ([time, expression, expected]) =>
      Effect.gen(function* () {
        expect(
          yield* answers(`select ${expression} from events`, [time], {
            timezone: "America/Sao_Paulo",
            now: "2019-06-01T12:00:00.000000Z",
          }),
        ).toEqual([[`${expected}:00:00.000000000Z`]]);
      }),
  );

  it.effect("reads its date, clock and weeks", () =>
    Effect.gen(function* () {
      const next = `${DAY} + INTERVAL 1 DAY`;
      for (const [expression, expected] of [
        [`toDate(${next})`, "2026-11-01"],
        [`toHour(${next})`, 0],
        [`toString(${next})`, "2026-11-01 00:00:00"],
        [`toStartOfWeek(${next})`, "2026-11-01"],
        [`toStartOfWeek(${next}, 1)`, "2026-10-26"],
        [`toStartOfMonth(${next})`, "2026-11-01"],
        [`dateDiff('day', ${DAY}, ${next})`, 1],
      ] as const) {
        expect(
          yield* answers(
            `select ${expression} from events`,
            ["2026-10-31T16:00:00"],
            { timezone: "America/New_York" },
          ),
        ).toEqual([[expected]]);
      }
    }),
  );

  it.effect("keeps a missing time missing", () =>
    Effect.gen(function* () {
      const none = "if(event = 'none', timestamp, NULL)";
      expect(
        yield* answers(
          `select toStartOfDay(${none}) + INTERVAL 1 DAY, toStartOfDay(${none} + INTERVAL 1 DAY) from events`,
          ["2026-10-31T16:00:00"],
          { timezone: "America/New_York" },
        ),
      ).toEqual([[null, null]]);
    }),
  );

  it.effect("moves an unmatched join's empty time", () =>
    Effect.gen(function* () {
      expect(
        yield* answers(
          "select toStartOfDay(b.timestamp) + INTERVAL 1 DAY from events as a left join events as b on a.uuid = b.event",
          ["2026-10-31T16:00:00"],
          { timezone: "America/New_York" },
        ),
      ).toEqual([["1970-01-01T05:00:00.000000000Z"]]);
    }),
  );

  it.effect("filters, groups and sorts by the next day", () =>
    Effect.gen(function* () {
      const times = [
        "2026-10-31T03:59:59",
        "2026-10-31T04:00:00",
        "2026-11-01T03:59:59",
        "2026-11-01T04:00:00",
        "2026-11-02T04:59:59",
      ];
      const env = { timezone: "America/New_York" };
      const next = `${DAY} + INTERVAL 1 DAY`;
      expect(
        yield* answers(
          `select ${next} as d, count() from events where ${next} >= toDateTime('2026-11-01 00:00:00') group by d order by d`,
          times,
          env,
        ),
      ).toEqual([
        ["2026-11-01T04:00:00.000000000Z", 2],
        ["2026-11-02T05:00:00.000000000Z", 2],
      ]);
      expect(
        yield* answers(
          "select toStartOfDay(min(timestamp)) + INTERVAL 1 DAY from events",
          times,
          env,
        ),
      ).toEqual([["2026-10-31T04:00:00.000000000Z"]]);
      expect(
        yield* answers(
          `select ${DAY} as d, d + INTERVAL 1 DAY as e, count() from events group by d, e order by e desc limit 1`,
          times,
          env,
        ),
      ).toEqual([
        ["2026-11-01T04:00:00.000000000Z", "2026-11-02T05:00:00.000000000Z", 2],
      ]);
    }),
  );
});

describe("the size of a day plus an interval", () => {
  it.each([
    "America/New_York",
    "Europe/Berlin",
    "Europe/London",
    "America/Santiago",
    "Asia/Beirut",
  ])("fits a query that groups and sorts by it in %s", (timezone) => {
    for (const expression of [
      `${DAY} + INTERVAL 1 DAY`,
      `${DAY} - INTERVAL 1 MONTH`,
      "toStartOfDay(timestamp + INTERVAL 1 DAY)",
      `toString(${DAY} + INTERVAL 1 DAY)`,
    ]) {
      expect(() =>
        sqlOf(
          `select ${expression} as d, count() from events group by d order by d`,
          { timezone },
        ),
      ).not.toThrow();
    }
  });
});
