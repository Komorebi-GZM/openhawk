import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { ContentHash } from "../api/symbol-set-rules.ts";
import { SymbolIndexCache } from "./symbol-caches.ts";

it("accepts bounded lowercase hexadecimal content hashes", () => {
  const valid = Schema.is(ContentHash);
  expect(valid("abc123")).toBe(true);
  expect(valid("a".repeat(128))).toBe(true);
  expect(valid("a".repeat(129))).toBe(false);
  expect(valid("")).toBe(false);
});

it("evicts the oldest symbol entry even when values are small", () => {
  const cache = new SymbolIndexCache();
  for (let index = 0; index <= 4096; index += 1) {
    cache.remember(String(index), "ok");
  }
  expect(cache.get("0")).toBeUndefined();
  expect(cache.get("4096")).toBe("ok");
});
