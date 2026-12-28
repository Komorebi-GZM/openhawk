import { describe, expect, it } from "@effect/vitest";

import {
  MAX_WARNING_KEYS,
  WARNING_INTERVAL_MS,
  WarningThrottle,
  countWarnings,
} from "./warning-throttle.ts";

const numbered = Array.from(
  { length: MAX_WARNING_KEYS + 5 },
  (_unused, index) => `key-${String(index)}`,
);
const once = (keys: readonly string[]) => new Map(keys.map((key) => [key, 1]));

describe("warning throttle", () => {
  it("caps distinct keys per batch and keeps counting the ones it holds", () => {
    const first = numbered.slice(0, MAX_WARNING_KEYS);
    expect(countWarnings([...numbered, "key-0", "key-24"])).toEqual(
      new Map([...once(first), ["key-0", 2]]),
    );
    expect(countWarnings([])).toEqual(new Map());
  });

  it("lets a key through at most once a minute, carrying the count held since", () => {
    const throttle = new WarningThrottle();
    const take = (counts: Readonly<Record<string, number>>, now: number) =>
      Object.fromEntries(throttle.take(new Map(Object.entries(counts)), now));
    expect(take({ one: 2 }, 0)).toEqual({ one: 2 });
    expect(take({ one: 3 }, 1000)).toEqual({});
    expect(take({ one: 4, two: 1 }, 59_999)).toEqual({ two: 1 });
    expect(take({ one: 5 }, WARNING_INTERVAL_MS)).toEqual({ one: 12 });
    expect(take({ one: 1 }, WARNING_INTERVAL_MS + 1)).toEqual({});
  });

  it("holds at most 20 keys and frees only idle ones", () => {
    const throttle = new WarningThrottle();
    const first = once(numbered.slice(0, MAX_WARNING_KEYS));
    expect(throttle.take(first, 0)).toEqual(first);
    expect(throttle.take(once(["x"]), 30_000)).toEqual(new Map());
    expect(throttle.take(new Map([["key-0", 7]]), 30_000)).toEqual(new Map());
    expect(throttle.take(once(["y"]), 60_000)).toEqual(once(["y"]));
    expect(throttle.take(once(["key-0"]), 60_000)).toEqual(
      new Map([["key-0", 8]]),
    );
  });
});
