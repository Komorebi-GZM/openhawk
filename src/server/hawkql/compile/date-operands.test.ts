import { expect, it } from "vitest";

import { EMPTY_LAYOUT } from "./index.ts";
import { ENV, rejection, sqlOf } from "./testing.ts";

const env = {
  ...ENV,
  layout: {
    ...EMPTY_LAYOUT,
    propertyTypes: new Map([["due", "DateTime"] as const]),
  },
};

it.each([
  "properties.due > 5",
  "5 <= properties.due",
  "properties.due = 5",
  "properties.due in (5, 6)",
  "properties.due between 1 and 2",
  "toDate(timestamp) != 1.5",
  "properties.due",
  "not properties.due",
  "properties.due and event = 'x'",
])("a date isn't a number or a condition: %s", (condition) => {
  expect(rejection(`select event from events where ${condition}`, env)).toBe(
    "type_mismatch",
  );
});

it("a date is still compared with a date made from a number", () => {
  expect(
    sqlOf(
      "select event from events where properties.due > fromUnixTimestamp(1767225600)",
      env,
    ),
  ).toContain(">");
});
