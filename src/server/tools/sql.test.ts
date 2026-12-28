import { expect, it } from "@effect/vitest";

import { withoutClosing } from "./sql.ts";

it.each([
  ["SELECT 1", "SELECT 1"],
  ["SELECT 1;", "SELECT 1"],
  [" SELECT 1 ;;;", "SELECT 1"],
  ["SELECT ';;'", "SELECT ';;'"],
  ["SELECT 1; SELECT 2;", "SELECT 1; SELECT 2"],
  ["SELECT 1; ", "SELECT 1;"],
  [";;", ""],
])("leaves out the semicolons that close %j", (sent, query) => {
  expect(withoutClosing(sent)).toBe(query);
});

it("reads a long row of semicolons at once", () => {
  const sent = `${";".repeat(100_000)}x`;
  const started = performance.now();
  expect(withoutClosing(sent)).toBe(sent);
  expect(performance.now() - started).toBeLessThan(500);
});
