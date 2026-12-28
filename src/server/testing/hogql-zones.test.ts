import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { at } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const EVENTS = [at(1, "2026-12-08T05:00:00.000000Z")];

const answer = (expression: string, timezone: string, events = EVENTS) =>
  Effect.gen(function* () {
    const text = `select ${expression} from events`;
    const options = { env: { timezone } };
    const standIn = yield* runOnStandIn(text, events, options);
    const duckDb = yield* runInMemory(text, events, options);
    return [standIn.rows, duckDb.rows];
  });

const sinceNow = (now: string) =>
  runInMemory(
    "select toDateTime('2026-12-08 12:00:00') > toDate(timestamp), toDate(timestamp) >= now() - interval 7 day from events",
    EVENTS,
    { env: { timezone: "America/New_York", now } },
  );

describe("local times the clocks skip or repeat, as in ClickHouse 26.9", () => {
  it.effect.each([
    ["America/New_York", "'2026-03-08 01:59:59'", "2026-03-08T06:59:59"],
    ["America/New_York", "'2026-03-08 02:30:00'", "2026-03-08T06:30:00"],
    ["America/New_York", "'2026-11-01 01:30:00'", "2026-11-01T05:30:00"],
    ["Australia/Adelaide", "'2026-10-04 02:30:00'", "2026-10-03T16:00:00"],
    ["Australia/Lord_Howe", "'2026-10-04 02:15:00'", "2026-10-03T15:15:00"],
    ["America/Santiago", "'2026-09-06 00:30:00'", "2026-09-06T03:30:00"],
    ["America/Santiago", "toDate('2026-09-06')", "2026-09-06T04:00:00"],
  ] as const)("%s reads %s as %s", ([timezone, text, expected]) =>
    Effect.gen(function* () {
      const utc = `${expected}.000000000Z`;
      expect(yield* answer(`toDateTime(${text})`, timezone)).toEqual([
        [[utc]],
        [[utc]],
      ]);
    }),
  );

  it.effect.each([
    ["'2026-03-07 02:30:00'", "+ INTERVAL 1 DAY", "2026-03-08T06:30:00"],
    ["'2026-03-09 02:30:00'", "- INTERVAL 1 DAY", "2026-03-08T06:30:00"],
    ["'2026-02-08 02:30:00'", "+ INTERVAL 1 MONTH", "2026-03-08T06:30:00"],
    ["'2026-10-31 01:30:00'", "+ INTERVAL 1 DAY", "2026-11-01T05:30:00"],
  ] as const)("%s %s", ([text, shift, expected]) =>
    Effect.gen(function* () {
      const utc = `${expected}.000000000Z`;
      expect(
        yield* answer(`toDateTime(${text}) ${shift}`, "America/New_York"),
      ).toEqual([[[utc]], [[utc]]]);
    }),
  );
});

describe("the start of a day, as in ClickHouse 27.1", () => {
  it.effect.each([
    ["America/New_York", "2026-03-08T16:00:00Z", "2026-03-08 00:00:00"],
    ["America/New_York", "2026-11-01T16:00:00Z", "2026-11-01 00:00:00"],
    ["Asia/Kathmandu", "2026-12-08T12:00:00Z", "2026-12-08 00:00:00"],
    ["America/Santiago", "2026-04-05T15:00:00Z", "2026-04-05 00:00:00"],
    ["America/Santiago", "2026-09-06T15:00:00Z", "2026-09-06 01:00:00"],
    ["Asia/Beirut", "2026-03-29T09:00:00Z", "2026-03-29 01:00:00"],
    ["America/Havana", "2026-03-08T16:00:00Z", "2026-03-08 01:00:00"],
  ] as const)("%s reads %s as %s", ([timezone, time, expected]) =>
    Effect.gen(function* () {
      expect(
        yield* answer("toString(toStartOfDay(timestamp))", timezone, [
          at(1, time),
        ]),
      ).toEqual([[[expected]], [[expected]]]);
    }),
  );

  const start = "toStartOfDay(timestamp)";
  it.effect.each([
    [
      "America/New_York",
      "2026-03-07",
      `${start} + INTERVAL 1 DAY`,
      "2026-03-08 00:00:00",
    ],
    [
      "America/New_York",
      "2026-11-02",
      `${start} - INTERVAL 1 DAY`,
      "2026-11-01 00:00:00",
    ],
    [
      "Europe/London",
      "2026-03-30",
      `${start} - INTERVAL 1 WEEK`,
      "2026-03-23 00:00:00",
    ],
    [
      "Australia/Sydney",
      "2026-09-03",
      `${start} + INTERVAL 1 MONTH`,
      "2026-10-04 00:00:00",
    ],
    [
      "America/Santiago",
      "2025-09-06",
      `${start} + INTERVAL 1 DAY`,
      "2025-09-06 23:00:00",
    ],
    [
      "America/Santiago",
      "2025-09-08",
      `${start} - INTERVAL 1 DAY`,
      "2025-09-06 23:00:00",
    ],
    [
      "America/Havana",
      "2025-11-01",
      `${start} + INTERVAL 1 DAY`,
      "2025-11-02 00:00:00",
    ],
    [
      "America/New_York",
      "2026-03-07",
      "toStartOfDay(timestamp + INTERVAL 1 DAY)",
      "2026-03-08 00:00:00",
    ],
  ] as const)("in %s, %s: %s is %s", ([timezone, date, expression, expected]) =>
    Effect.gen(function* () {
      const text = `toString(${expression})`;
      const events = [at(1, `${date}T16:00:00Z`)];
      expect(yield* answer(text, timezone, events)).toEqual([
        [[expected]],
        [[expected]],
      ]);
    }),
  );

  it.effect.each([
    ["Pacific/Kwajalein", "1969-12-31 00:00:00"],
    ["America/New_York", "1969-12-31 00:00:00"],
    ["Asia/Tokyo", "1970-01-01 00:00:00"],
  ] as const)(
    "%s reads an unmatched join's empty time as %s",
    ([timezone, expected]) =>
      Effect.gen(function* () {
        const query =
          "select toString(toStartOfDay(b.timestamp)) from events as a left join events as b on a.uuid = b.event";
        const options = { env: { timezone } };
        const standIn = yield* runOnStandIn(query, EVENTS, options);
        const duckDb = yield* runInMemory(query, EVENTS, options);
        expect([standIn.rows, duckDb.rows]).toEqual([
          [[expected]],
          [[expected]],
        ]);
      }),
  );

  it.effect("reads its date, hour and distance from the zone's clock", () =>
    Effect.gen(function* () {
      const day = "toStartOfDay(timestamp)";
      const row = ["2026-12-08", 0, 0];
      expect(
        yield* answer(
          `toDate(${day}), toHour(${day}), dateDiff('day', ${day}, timestamp)`,
          "America/New_York",
        ),
      ).toEqual([[row], [row]]);
    }),
  );
});

describe("a time as a number, as in ClickHouse 27.1", () => {
  it.effect("counts seconds, and days for a date", () =>
    Effect.gen(function* () {
      const row = [1_796_706_000, 1_796_706_000.75, 20_795, 20_795];
      expect(
        yield* answer(
          "timestamp::int, timestamp::float, toDate(timestamp)::int, toDate(timestamp)::float",
          "America/New_York",
          [at(1, "2026-12-08T05:00:00.750000Z")],
        ),
      ).toEqual([[row], [row]]);
    }),
  );
});

describe("a time with its own offset", () => {
  it.effect.each([
    "timestamp = '2026-12-08T10:30:00.000000000+05:30'",
    "timestamp = '2026-12-07 21:00:00-08:00'",
    "timestamp between '2026-12-08T00:00:00-05:00' and '2026-12-08T05:00:00Z'",
    "timestamp = toDateTime('2026-12-08T00:00:00-05:00')",
  ])("%s", (condition) =>
    Effect.gen(function* () {
      expect(
        yield* answer(`countIf(${condition})`, "America/New_York"),
      ).toEqual([[[1]], [[1]]]);
    }),
  );

  it.each([
    "2026-12-08T00:00:00-24:00",
    "2026-12-08T00:00:00123Z",
    "2026-12-08T10:30:00.0000001+05:30",
    "2026-12-08T05:00:00.000000100Z",
  ])("%s is refused", (text) => {
    expect(() =>
      compiled(`select count() from events where timestamp > '${text}'`, {
        timezone: "America/New_York",
      }),
    ).toThrow("isn't a date-time");
  });
});

describe("a skipped local time in a zone that a UTC project names", () => {
  it.effect.each([
    "toDateTime('2026-03-08 02:30:00', 'America/New_York')",
    "toDateTime('2026-03-07 02:30:00', 'America/New_York') + INTERVAL 1 DAY",
  ])("%s keeps its answer", (expression) =>
    Effect.gen(function* () {
      const kept = "2026-03-08T07:30:00.000000000Z";
      expect(yield* answer(expression, "UTC")).toEqual([[[kept]], [[kept]]]);
    }),
  );
});

describe("a date between date-times in a zone that a UTC project names", () => {
  it.effect("keeps its answer", () =>
    Effect.gen(function* () {
      const local = "toTimeZone(timestamp, 'America/New_York')";
      expect(
        yield* answer(
          `toDate(${local}) not between ${local} and toDate('2026-12-08')`,
          "UTC",
        ),
      ).toEqual([[[true]], [[true]]]);
    }),
  );
});

describe("a date beside date-times in New York, as in ClickHouse 26.9", () => {
  it.effect.each([
    [
      "between toDateTime('2026-12-08 00:00:00') and toDateTime('2026-12-08 01:00:00')",
      true,
    ],
    [
      "between toDateTime('2026-12-07 23:00:00') and toDate('2026-12-08')",
      true,
    ],
    [
      "not between toDateTime('2026-12-08 00:00:00') and toDate('2026-12-09')",
      false,
    ],
    [">= toDateTime('2026-12-08 00:00:00')", true],
    [">= toDateTime('2026-12-08 12:00:00')", false],
    ["> toDateTime('2026-12-08 00:00:00')", false],
    ["> toDateTime('2026-12-08 12:00:00')", false],
    ["<= toDateTime('2026-12-08 00:00:00')", true],
    ["<= toDateTime('2026-12-08 12:00:00')", true],
    ["< toDateTime('2026-12-08 00:00:00')", false],
    ["< toDateTime('2026-12-08 12:00:00')", true],
    ["= toDateTime('2026-12-08 00:00:00')", true],
    ["= toDateTime('2026-12-08 12:00:00')", false],
    ["!= toDateTime('2026-12-08 00:00:00')", false],
    ["!= toDateTime('2026-12-08 12:00:00')", true],
    ["in (toDateTime('2026-12-08 00:00:00'))", true],
    ["in (toDateTime('2026-12-08 05:00:00'))", true],
    [
      "not in (toDateTime('2026-12-08 05:00:00'), toDateTime('2026-12-09 00:00:00'))",
      false,
    ],
    ["in (toDateTime('2026-12-07 19:00:00'))", false],
  ] as const)("toDate(timestamp) %s", ([comparison, expected]) =>
    Effect.gen(function* () {
      expect(
        yield* answer(`toDate(timestamp) ${comparison}`, "America/New_York"),
      ).toEqual([[[expected]], [[expected]]]);
    }),
  );

  it.effect("reads a time first, and a time worked out from now()", () =>
    Effect.gen(function* () {
      expect((yield* sinceNow("2026-12-15T05:00:00.000000Z")).rows).toEqual([
        [true, true],
      ]);
      expect((yield* sinceNow("2026-12-15T05:00:01.000000Z")).rows).toEqual([
        [true, false],
      ]);
    }),
  );

  it.effect.each([
    [
      "America/New_York",
      "toDate('2026-12-08') in (toDateTime('2026-12-08 05:00:00', 'UTC'))",
      true,
    ],
    [
      "UTC",
      "toDate('2026-12-08') in (toDateTime('2026-12-08 05:00:00', 'Asia/Kolkata'))",
      true,
    ],
    [
      "America/New_York",
      "toDate('2026-12-08') not in (toDateTime(NULL))",
      true,
    ],
    [
      "America/New_York",
      "toDateTime('2026-12-08 12:00:00') not between toDate(NULL) and toDate('2026-12-09')",
      false,
    ],
    [
      "Etc/GMT+1",
      "toDate('1969-02-28') <= toDateTime('1969-01-29 22:59:59.999999') + INTERVAL 1 MONTH",
      true,
    ],
    [
      "America/New_York",
      "(select toDate(max(timestamp)) = toDateTime('2026-12-08 12:00:00') from events where 1 = 0)",
      false,
    ],
  ] as const)("in %s, %s is %s", ([timezone, expression, expected]) =>
    Effect.gen(function* () {
      expect(yield* answer(expression, timezone)).toEqual([
        [[expected]],
        [[expected]],
      ]);
    }),
  );

  it("refuses to compare them through a subquery", () => {
    expect(() =>
      compiled(
        "select toDate(timestamp) in (select timestamp from events) from events",
        { timezone: "America/New_York" },
      ),
    ).toThrow("can't compare a date with a date-time");
  });
});

describe("the start of a period that now() is in, as in ClickHouse 26.9", () => {
  it.effect.each([
    ["toStartOfWeek", "2026-11-01T04:00:00"],
    ["toMonday", "2026-10-26T04:00:00"],
    ["toStartOfMonth", "2026-11-01T04:00:00"],
    ["toStartOfQuarter", "2026-10-01T04:00:00"],
    ["toStartOfYear", "2026-01-01T05:00:00"],
    ["toStartOfDay", "2026-11-01T04:00:00"],
  ] as const)("%s", ([name, expected]) =>
    Effect.gen(function* () {
      const start = Date.parse(`${expected}Z`);
      const events = [
        at(1, `${new Date(start - 1000).toISOString().slice(0, 19)}.000000Z`),
        at(2, `${expected}.000000Z`),
      ];
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          `select count() from events where timestamp >= ${name}(now())`,
          events,
          {
            env: {
              timezone: "America/New_York",
              now: "2026-11-02T04:30:00.000000Z",
            },
          },
        );
        expect(rows).toEqual([[1]]);
      }
    }),
  );
});
