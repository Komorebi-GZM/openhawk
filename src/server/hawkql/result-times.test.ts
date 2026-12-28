import { describe, expect, it } from "@effect/vitest";

import { compiled } from "./compile/testing.ts";
import { inTimezone } from "./result-times.ts";

const JANUARY = "2026-01-15T03:30:00.123456000Z";
const JULY = "2026-07-15T03:30:00.123456000Z";

const returned = (columns: string, row: readonly unknown[], timezone: string) =>
  inTimezone(
    compiled(`select ${columns} from events`, { timezone }).columns.map(
      ({ ty }) => ty,
    ),
    [row],
    timezone,
  )[0];

describe("times in a query's result", () => {
  it.each([
    [
      "America/New_York",
      "2026-01-14T22:30:00.123456-05:00",
      "2026-07-14T23:30:00.123456-04:00",
    ],
    [
      "Asia/Kolkata",
      "2026-01-15T09:00:00.123456+05:30",
      "2026-07-15T09:00:00.123456+05:30",
    ],
    ["UTC", "2026-01-15T03:30:00.123456Z", "2026-07-15T03:30:00.123456Z"],
  ])("carry the offset of %s", (timezone, winter, summer) => {
    expect(
      returned("timestamp, created_at", [JANUARY, JULY], timezone),
    ).toEqual([winter, summer]);
  });

  it.each(["America/New_York", "UTC"])(
    "follow a timezone that the query names in a project on %s",
    (timezone) => {
      expect(
        returned("toTimeZone(timestamp, 'Asia/Kolkata')", [JANUARY], timezone),
      ).toEqual(["2026-01-15T09:00:00.123456+05:30"]);
    },
  );

  it("have no offset when they come from fromUnixTimestamp()", () => {
    const at = "2026-01-01T00:00:00.000000000Z";
    const made = "fromUnixTimestamp(1767225600)";
    const next = "2026-01-02T00:00:00.000000000Z";
    expect(
      returned(
        `${made}, toStartOfDay(${made}), ${made} + INTERVAL 1 DAY, toDateTime(${made}), toTimeZone(${made}, 'Asia/Kolkata'), dateTrunc('minute', ${made}, 'UTC')`,
        [at, at, next, at, at, at],
        "America/New_York",
      ),
    ).toEqual([
      "2026-01-01T00:00:00",
      "2026-01-01T00:00:00",
      "2026-01-02T00:00:00",
      "2025-12-31T19:00:00-05:00",
      "2026-01-01T05:30:00+05:30",
      "2026-01-01T00:00:00Z",
    ]);
  });

  it("have six decimals, or none on a whole second", () => {
    const read = [".120000000Z", ".000001000Z", ".5Z", ".000000000Z", "Z"];
    const shown = [".120000", ".000001", ".500000", "", ""];
    for (const [timezone, second, offset] of [
      ["UTC", "2026-01-15T03:30:00", "Z"],
      ["Africa/Lagos", "2026-01-15T04:30:00", "+01:00"],
    ] as const) {
      expect(
        returned(
          "groupArray(timestamp)",
          [read.map((each) => `2026-01-15T03:30:00${each}`)],
          timezone,
        ),
      ).toEqual([shown.map((each) => `${second}${each}${offset}`)]);
    }
  });

  it("change inside an array, and leave text, days and nulls alone", () => {
    expect(
      returned(
        "groupArray(timestamp), max(event), toDate(max(timestamp)), max(timestamp)",
        [[JANUARY], JANUARY, "2026-01-14", null],
        "America/New_York",
      ),
    ).toEqual([
      ["2026-01-14T22:30:00.123456-05:00"],
      JANUARY,
      "2026-01-14",
      null,
    ]);
  });
});
