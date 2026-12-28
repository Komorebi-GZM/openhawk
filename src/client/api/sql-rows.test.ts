import { expect, it } from "@effect/vitest";

import { rowsOf } from "./sql.ts";

it("keeps every column when some share a name", () => {
  expect(
    rowsOf({
      columns: ["email", "email", "day", "email"],
      results: [["pay@x.test", "ship@x.test", "2026-12-01", null]],
    }),
  ).toEqual([
    {
      email: "pay@x.test",
      "email (2)": "ship@x.test",
      day: "2026-12-01",
      "email (3)": null,
    },
  ]);
});

it("leaves a column's own name to it when another column repeats", () => {
  expect(
    rowsOf({
      columns: ["event", "event", "event (2)", "event"],
      results: [["a", "b", "c", "d"]],
    }),
  ).toEqual([
    { event: "a", "event (3)": "b", "event (2)": "c", "event (4)": "d" },
  ]);
});
