import { beforeAll, describe, expect, it } from "@effect/vitest";

import { loadParser } from "../../../cloud/sql/check-query.ts";
import { TIMEZONES } from "../../api/project-choices.ts";
import type { Binary, Expr } from "../ast.ts";
import { clockOfDayStart } from "./day-clock.ts";
import { ENV, rejection, sqlOf } from "./testing.ts";
import {
  ianaZone,
  instantOfWall,
  isoMicros,
  MICROS,
  parseWall,
  transitionsBetween,
  wallAt,
} from "./timezone.ts";
import { unify } from "./types.ts";
import { instantOfClock, startOfDay, wallClock } from "./zoned.ts";

beforeAll(() => loadParser());

const ZONES = [
  "America/New_York",
  "Europe/London",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
  "UTC",
];

const TS: Expr = { kind: "columnRef", relation: "t1", name: "timestamp" };
const HOUR = 3600n * MICROS.second;

class Guard extends Error {}

const micros = (text: string): bigint => {
  const value = parseWall(text);
  if (value === undefined) {
    throw new Error(`bad instant ${text}`);
  }
  return value;
};

const UNIT: Record<string, bigint> = {
  second: MICROS.second,
  minute: 60n * MICROS.second,
  hour: HOUR,
  day: MICROS.day,
};

const evaluateBinary = (
  expr: Binary,
  bound: bigint,
  recur: (node: Expr, at: bigint) => bigint,
): bigint => {
  const left = recur(expr.left, bound);
  if (expr.right.kind === "interval") {
    const { value } = expr.right;
    const amount =
      value.kind === "constant" && typeof value.value === "bigint"
        ? value.value
        : 0n;
    const step = amount * (UNIT[expr.right.unit] ?? 0n);
    return expr.op === "+" ? left + step : left - step;
  }
  const right = recur(expr.right, bound);
  if (expr.op === "=") {
    return left === right ? 1n : 0n;
  }
  if (expr.op === "<") {
    return left < right ? 1n : 0n;
  }
  if (expr.op === ">=") {
    return left >= right ? 1n : 0n;
  }
  throw new Error(`unexpected operator ${expr.op}`);
};

const evaluate = (expr: Expr, bound: bigint): bigint => {
  switch (expr.kind) {
    case "columnRef": {
      return bound;
    }
    case "cast": {
      if (
        expr.expr.kind === "constant" &&
        typeof expr.expr.value === "string"
      ) {
        return micros(expr.expr.value);
      }
      if (expr.expr.kind === "call" && expr.expr.name === "concat") {
        throw new Guard("guard");
      }
      return evaluate(expr.expr, bound);
    }
    case "binary": {
      return evaluateBinary(expr, bound, evaluate);
    }
    case "case": {
      const wanted =
        expr.subject === undefined ? 1n : evaluate(expr.subject, bound);
      for (const arm of expr.whens) {
        if (evaluate(arm.condition, bound) === wanted) {
          return evaluate(arm.result, bound);
        }
      }
      if (expr.otherwise === undefined) {
        throw new Error("no arm matched");
      }
      return evaluate(expr.otherwise, bound);
    }
    case "call": {
      const [unit, value] = expr.args;
      if (
        expr.name !== "date_trunc" ||
        unit?.kind !== "constant" ||
        value === undefined
      ) {
        throw new Error(`unexpected call ${expr.name}`);
      }
      const size = UNIT[String(unit.value)] ?? 1n;
      const wall = evaluate(value, bound);
      return wall - (((wall % size) + size) % size);
    }
    case "alias":
    case "array":
    case "between":
    case "constant":
    case "field":
    case "hidden":
    case "in":
    case "index":
    case "interval":
    case "isNull":
    case "logical":
    case "negate":
    case "not":
    case "placeholder":
    case "star":
    case "subquery":
    case "tuple":
    default: {
      throw new Error(`unexpected ${expr.kind}`);
    }
  }
};

const env = { ...ENV, now: "2026-12-15T12:00:00.000000Z" };
const start = micros("2025-01-01T00:00:00Z");
const end = micros("2026-12-15T00:00:00Z");

const probes = (zone: string): bigint[] => {
  const edges = transitionsBetween(zone, start, end).flatMap((change) => [
    change.at - 1n,
    change.at,
    change.at + 1n,
    change.at - HOUR,
    change.at + HOUR,
  ]);
  const spread = Array.from(
    { length: 60 },
    (_unused, index) =>
      start + (BigInt(index) * (end - start)) / 60n + 1_234_567n,
  );
  return [...edges, ...spread];
};

describe("IANA zone names", () => {
  it.each([
    ...ZONES,
    "Europe/Berlin",
    "EST5EDT",
    "America/Argentina/Buenos_Aires",
    "Etc/GMT+5",
  ])("accepts %s", (zone) => {
    expect(ianaZone(zone)).toBe(zone);
  });

  it.each([
    "america/new_york",
    "+05:00",
    "Mars/Phobos",
    "UTC+1",
    "",
    "utc",
    "America/New_York'",
    "US/EASTERN",
    "America/Argentina/Buenos_aires",
    "Europe/LONDON",
  ])("refuses %j", (zone) => {
    expect(ianaZone(zone)).toBeUndefined();
  });

  it("accepts every name of the project time zone list, and only those", () => {
    expect(TIMEZONES.filter((zone) => ianaZone(zone) !== zone)).toEqual([]);
    expect(
      rejection("select toTimeZone(timestamp, 'US/EASTERN') from events"),
    ).toBe("invalid_timezone");
  });

  it("answers 400 for an invalid zone anywhere one is named", () => {
    expect(rejection("select 1", { timezone: "Mars/Phobos" })).toBe(
      "invalid_timezone",
    );
    expect(
      rejection("select toTimeZone(timestamp, 'Mars/Phobos') from events"),
    ).toBe("invalid_timezone");
    expect(
      rejection(
        "select toStartOfDay(timestamp, 'america/new_york') from events",
      ),
    ).toBe("invalid_timezone");
    expect(
      rejection("select toDateTime('2026-01-01', event) from events"),
    ).toBe("invalid_timezone");
  });
});

describe("the DST ladder", () => {
  it("finds New York's 2026 changes to the second", () => {
    expect(
      transitionsBetween(
        "America/New_York",
        micros("2026-01-01T00:00:00Z"),
        end,
      ).map((change) => [isoMicros(change.at), change.before, change.after]),
    ).toEqual([
      ["2026-03-08T07:00:00.000000Z", -18_000, -14_400],
      ["2026-11-01T06:00:00.000000Z", -14_400, -18_000],
    ]);
  });

  it("shifts Lord Howe by half an hour and Kolkata by a constant 5:30", () => {
    const lordHowe = sqlOf(
      "select toDate(toTimeZone(timestamp, 'Australia/Lord_Howe')) from events",
    );
    expect(lordHowe).toContain(`+ INTERVAL '630 minutes'`);
    expect(lordHowe).toContain(`+ INTERVAL '660 minutes'`);
    const kolkata = sqlOf(
      "select toDate(toTimeZone(timestamp, 'Asia/Kolkata')) from events",
    );
    expect(kolkata).toContain(`+ INTERVAL '330 minutes'`);
    expect(kolkata.match(/INTERVAL/gu)).toHaveLength(1);
  });

  it("prints nothing new for UTC", () => {
    expect(
      sqlOf("select toDate(toTimeZone(timestamp, 'UTC')) from events"),
    ).toBe(sqlOf("select toDate(timestamp) from events"));
  });

  it.each(ZONES)(
    "reads %s's wall clock exactly, ±1 µs around every change",
    (zone) => {
      const ladder = wallClock(env, zone, TS);
      for (const instant of probes(zone)) {
        expect(isoMicros(evaluate(ladder, instant))).toBe(
          isoMicros(wallAt(zone, instant)),
        );
      }
    },
  );

  it.each(ZONES)("maps %s's wall clock back to the instant", (zone) => {
    const ladder = instantOfClock(env, zone, TS);
    for (const instant of probes(zone)) {
      const wall = wallAt(zone, instant);
      for (const reading of [wall - 1n, wall, wall + 1n, wall - HOUR / 2n]) {
        expect(isoMicros(evaluate(ladder, reading))).toBe(
          isoMicros(instantOfWall(zone, reading)),
        );
      }
    }
  });

  it.each(ZONES)("starts %s's days on its own clock", (zone) => {
    const ladder = startOfDay(env, zone, TS);
    for (const instant of probes(zone)) {
      const wall = wallAt(zone, instant);
      const expected = instantOfWall(zone, (wall / MICROS.day) * MICROS.day);
      expect(isoMicros(evaluate(ladder, instant))).toBe(isoMicros(expected));
    }
  });

  it.each([...ZONES, "America/Santiago", "Asia/Beirut", "America/Havana"])(
    "reads the clock at the start of %s's days",
    (zone) => {
      for (const probe of probes(zone)) {
        const dayStart = evaluate(startOfDay(env, zone, TS), probe);
        expect(
          isoMicros(evaluate(clockOfDayStart(env, zone, TS), dayStart)),
        ).toBe(isoMicros(wallAt(zone, dayStart)));
      }
    },
  );

  it.each([0, 1, 2, 3, 4, 5])(
    "reads the clock at the start of the day that stands for no time, in every sixth zone from %i",
    (first) => {
      for (const zone of TIMEZONES.filter((_zone, at) => at % 6 === first)) {
        const dayStart = evaluate(startOfDay(env, zone, TS), 0n);
        expect([
          zone,
          isoMicros(evaluate(clockOfDayStart(env, zone, TS), dayStart)),
        ]).toEqual([zone, isoMicros(wallAt(zone, dayStart))]);
      }
    },
  );

  it.each([
    "America/New_York",
    "America/Santiago",
    "Asia/Beirut",
    "Asia/Gaza",
    "Atlantic/Azores",
  ])("fits the start of %s's days, shown as text, in one query", (timezone) => {
    expect(() =>
      sqlOf(
        "select toString(toStartOfDay(timestamp)) as day, count() from events group by day order by day",
        { timezone },
      ),
    ).not.toThrow();
  });

  it("moves a skipped reading forward and takes the earlier of a repeated one", () => {
    const zone = "America/New_York";
    expect(isoMicros(instantOfWall(zone, micros("2026-03-08 02:30:00")))).toBe(
      "2026-03-08T07:30:00.000000Z",
    );
    expect(isoMicros(instantOfWall(zone, micros("2026-11-01 01:30:00")))).toBe(
      "2026-11-01T05:30:00.000000Z",
    );
  });

  it("fails the query, never shifts wrongly, outside the ladder's years", () => {
    const ladder = wallClock(env, "Europe/London", TS);
    expect(() => evaluate(ladder, micros("2010-01-01T00:00:00Z"))).toThrow(
      Guard,
    );
    expect(() => evaluate(ladder, micros("2027-01-01T00:00:00Z"))).toThrow(
      Guard,
    );
    expect(
      sqlOf(
        "select toDate(toTimeZone(timestamp, 'Europe/London')) from events",
      ),
    ).toContain(
      `CAST(concat('HawkQL converts to Europe/London only between 2019-11-02T00:00:00.000000Z and 2026-12-18T00:00:00.000000Z; this query reads another time', substr(concat('.', CAST("t1"."timestamp" AS VARCHAR)), 1, 1)) AS TIMESTAMP)`,
    );
  });

  it.each(ZONES)(
    "converts %s's LEFT JOIN null-fill epoch instead of failing",
    (zone) => {
      expect(isoMicros(evaluate(wallClock(env, zone, TS), 0n))).toBe(
        isoMicros(wallAt(zone, 0n)),
      );
      expect(isoMicros(evaluate(instantOfClock(env, zone, TS), 0n))).toBe(
        isoMicros(instantOfWall(zone, 0n)),
      );
      const wall = wallAt(zone, 0n);
      const day = wall - (((wall % MICROS.day) + MICROS.day) % MICROS.day);
      expect(isoMicros(evaluate(startOfDay(env, zone, TS), 0n))).toBe(
        isoMicros(instantOfWall(zone, day)),
      );
    },
  );

  it("still guards an instant next to the null-fill epoch", () => {
    expect(() => evaluate(wallClock(env, "Europe/London", TS), 1n)).toThrow(
      Guard,
    );
  });

  it("compiles toTimeZone over a LEFT JOIN-filled timestamp", () => {
    expect(
      sqlOf(
        "select toString(toTimeZone(s.t, 'Europe/London')) from events e left join (select distinct_id, max(timestamp) as t from events group by distinct_id) s on e.distinct_id = s.distinct_id",
      ),
    ).toContain(`= CAST('1970-01-01T00:00:00.000000Z' AS TIMESTAMP)`);
  });
});

describe("NULL branches keep a toTimeZone zone", () => {
  it.each([
    [
      { base: "null", nullable: true },
      { base: "datetime", nullable: false, zone: "Asia/Kolkata" },
    ],
    [
      { base: "datetime", nullable: false, zone: "Asia/Kolkata" },
      { base: "null", nullable: true },
    ],
  ] as const)("unify(%j, %j)", (left, right) => {
    expect(unify(left, right)).toEqual({
      base: "datetime",
      nullable: true,
      zone: "Asia/Kolkata",
    });
  });

  it("leaves an unzoned type unzoned", () => {
    expect(
      unify(
        { base: "null", nullable: true },
        { base: "string", nullable: false },
      ),
    ).toEqual({ base: "string", nullable: true });
  });
});
