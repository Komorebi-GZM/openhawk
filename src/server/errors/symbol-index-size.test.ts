import { describe, expect, it } from "@effect/vitest";

import { MappingsError } from "./mappings.ts";
import { buildIndex } from "./symbol-index.ts";

const LONG = "k".repeat(1_000_000);
const map = (sourceRoot: string, sources: number) => ({
  version: 3,
  sourceRoot,
  sources: Array.from({ length: sources }, (_item, at) => `${at}.ts`),
  names: [],
  mappings: "AAAA",
});
const inSections = (sections: number, inner: unknown) => ({
  version: 3,
  sections: Array.from({ length: sections }, (_item, line) => ({
    offset: { line, column: 0 },
    map: inner,
  })),
});
const methods = (count: number) =>
  `x={${"k".repeat(980)}:{${Array.from({ length: count }, (_item, at) => `_${at}(){}`).join()}}}`;
const built = (minifiedSource: string, sourceMap: unknown) => () =>
  buildIndex({ minifiedSource, sourceMap: JSON.stringify(sourceMap) });

describe("a small source map that is large in full", () => {
  it.each([
    ["paths", map(LONG, 15), map(LONG, 17)],
    [
      "paths in sections",
      inSections(5, map(LONG, 3)),
      inSections(6, map(LONG, 3)),
    ],
  ])("is refused for its %s", (_what, kept, refused) => {
    expect(built("", kept)().sources.at(-1)).toContain(`${LONG}/`);
    expect(built("", refused)).toThrow(MappingsError);
  });

  it("is refused for its names", () => {
    expect(built(methods(15_000), map("", 1))().scopeNames).toHaveLength(
      15_000,
    );
    expect(built(methods(17_000), map("", 1))).toThrow(MappingsError);
  });
});
