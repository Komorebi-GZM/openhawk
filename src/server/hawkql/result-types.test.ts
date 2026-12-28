import { expect, it } from "vitest";

import { compiled } from "./compile/testing.ts";
import { inTimezone } from "./result-times.ts";
import { resultType } from "./result-types.ts";

it.each([
  ["event", "String"],
  ["properties.plan", "Nullable(String)"],
  ["count()", "Int64"],
  ["toFloat(properties.n)", "Nullable(Float64)"],
  ["avg(1)", "Float64"],
  ["event = 'x'", "UInt8"],
  ["toBool(1)", "Nullable(Bool)"],
  ["NULL", "Nullable(Nothing)"],
  ["[]", "Array(Nothing)"],
  ["toDateTime('2026-12-01 10:00:00')", "DateTime('Asia/Kolkata')"],
  [
    "toDateTime('2026-12-01 10:00:00', 'America/Los_Angeles')",
    "Nullable(DateTime64(6, 'America/Los_Angeles'))",
  ],
  [
    "[toDateTime('2026-12-01 10:00:00', 'UTC')]",
    "Array(Nullable(DateTime64(6, 'UTC')))",
  ],
  ["toString(toDateTime('2026-12-01 10:00:00', 'UTC'))", "Nullable(String)"],
  ["toString(toDateTime('2026-12-01 10:00:00'))", "String"],
  ["fromUnixTimestamp(1767225600)", "DateTime"],
  ["toTimeZone(timestamp, 'UTC')", "DateTime64(6, 'UTC')"],
  ["groupArray(timestamp)", "Array(DateTime64(6, 'Asia/Kolkata'))"],
  ["max(event)", "String"],
  ["max(timestamp)", "Nullable(DateTime64(6, 'Asia/Kolkata'))"],
])("the type of %s is %s", (written, name) => {
  const timezone = "Asia/Kolkata";
  const [column] = compiled(`select ${written} from events`, {
    timezone,
  }).columns;
  expect(column && resultType(column.ty, timezone)).toBe(name);
});

it("a filter on a time in a named zone stays a plain comparison", () => {
  const { sql } = compiled(
    "select event from events where timestamp > toDateTime('2026-12-01 10:00:00', 'UTC')",
  );
  expect(sql).toMatch(/WHERE \(?[^(]*"timestamp" > CAST/u);
});

it("shows a comparison as 1 or 0, and only a Bool as true or false", () => {
  const { columns } = compiled(
    "select event = 'x', true, [event = 'x'], toBool(1), properties.n is null from events",
  );
  expect(
    inTimezone(
      columns.map(({ ty }) => ty),
      [[true, true, [false, true], true, false]],
      "UTC",
    ),
  ).toEqual([[1, 1, [0, 1], true, 0]]);
});
