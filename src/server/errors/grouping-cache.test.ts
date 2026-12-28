import { expect, it } from "@effect/vitest";

import { GroupingCache } from "./grouping-cache.ts";

it("keeps timeout decisions scoped to a project and an absolute expiry", () => {
  const cache = new GroupingCache();
  expect(cache.choose(1, "first", "raw", false, 0)).toBe("raw");
  expect(cache.choose(1, "first", "load", true, 1)).toBe("raw");
  expect(cache.choose(1, "next", "load", true, 2)).toBe("raw");
  expect(cache.choose(1, "different", "save", true, 3)).toBe("save");
  expect(cache.choose(2, "first", "load", true, 4)).toBe("load");
  expect(cache.choose(1, "next", "load", true, 60_000)).toBe("load");
  expect(cache.choose(1, "next", "raw2", false, 60_001)).toBe("load");
});
