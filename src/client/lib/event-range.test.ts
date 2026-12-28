import { expect, it } from "@effect/vitest";

import {
  issueEventsAfter,
  longerRangeWith,
  shortestRangeWith,
} from "./event-range.ts";

const NOW = Date.parse("2026-12-21T12:00:00Z");

it.each([
  ["2026-12-01T00:00:00Z", 30],
  ["2026-10-01T00:00:00Z", 90],
  ["2025-01-01T00:00:00Z", "all"],
] as const)(
  "offers an issue last seen at %s the shortest range that shows it: %s",
  (lastSeen, range) => {
    expect(longerRangeWith(7, lastSeen, NOW)).toBe(range);
  },
);

it.each([
  ["2026-12-21T11:00:00Z", 1],
  ["2026-12-20T11:00:00Z", 7],
  ["2026-12-01T00:00:00Z", 30],
  ["2026-10-01T00:00:00Z", 90],
  ["2025-01-01T00:00:00Z", "all"],
] as const)(
  "starts a person last seen at %s with the shortest range that holds the visit: %s",
  (lastSeen, range) => {
    expect(shortestRangeWith(lastSeen, NOW)).toBe(range);
  },
);

it("offers nothing longer than all time", () => {
  expect(longerRangeWith("all", "2025-01-01T00:00:00Z", NOW)).toBeUndefined();
});

it.each([
  [1, "-24hStart"],
  [7, "-7dStart"],
  [30, "-30dStart"],
  ["all", "0001-01-01T00:00:00Z"],
] as const)(
  "lists an issue's events from where its count starts: %s days from %s",
  (range, after) => {
    expect(issueEventsAfter(range)).toBe(after);
  },
);
