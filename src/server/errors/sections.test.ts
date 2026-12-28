import { AnyMap, encodedMappings } from "@jridgewell/trace-mapping";
import { describe, expect, it } from "vitest";

import { flattenSections } from "./sections.ts";
import { buildIndex, loadIndex, resolvePosition } from "./symbol-index.ts";

const map = (mappings: string, more: object = {}) => ({
  version: 3,
  sources: ["a.ts"],
  names: [],
  mappings,
  ...more,
});
const at = (line: number, column: number, inner: unknown) => ({
  offset: { line, column },
  map: inner,
});
const trimmed = (mappings: string) => mappings.replace(/;+$/u, "");

const sectionsWith = (empty: string) => [
  at(
    0,
    3,
    map("AAAAA,CACC;AAAA,UAAU,oBAAD", {
      names: ["one"],
      sourceRoot: "/root",
      x_google_ignoreList: [0],
    }),
  ),
  at(1, 7, map(";;AACA,EAAEA", { sources: ["b.ts", null], names: ["two"] })),
  at(1, 7, map(empty)),
  at(9, 0, map("A,CAAC", { ignoreList: [0] })),
];

describe("indexed source maps", () => {
  it("maps a frame in a chunk whose map has sections, as Turbopack writes", () => {
    const minifiedSource = "function a(){return 1}function b(){boom()}";
    const sourceMap = JSON.stringify({
      version: 3,
      sources: [],
      sections: [
        at(0, 0, map("AAAA", { sources: ["turbopack:///[project]/one.ts"] })),
        at(0, 22, map("AAAA", { sources: ["turbopack:///[project]/two.ts"] })),
      ],
    });
    const index = loadIndex(buildIndex({ minifiedSource, sourceMap }));
    expect(resolvePosition(index, 1, 10)?.source).toContain("one.ts");
    expect(resolvePosition(index, 1, 36)).toMatchObject({
      source: "turbopack:///[project]/two.ts",
      line: 1,
    });
  });

  it("joins sections as trace-mapping does, but ends one where the next begins", () => {
    const theirs = new AnyMap(
      JSON.stringify({ version: 3, sections: sectionsWith("A") }),
    );
    const ours = flattenSections(sectionsWith(""));
    expect(trimmed(ours.mappings)).toBe(trimmed(encodedMappings(theirs)));
    expect(ours).toMatchObject({
      sources: theirs.resolvedSources,
      names: theirs.names,
      ignoreList: theirs.ignoreList,
    });
  });

  it.each([
    [
      "starts without a mapping",
      [at(0, 4, map("KAAA", { sources: ["b.ts"] }))],
    ],
    [
      "is empty",
      [at(0, 4, map("")), at(0, 9, map("AAAA", { sources: ["b.ts"] }))],
    ],
    [
      "has its first section further on",
      [
        at(0, 4, {
          version: 3,
          sections: [at(0, 5, map("AAAA", { sources: ["b.ts"] }))],
        }),
      ],
    ],
  ])("doesn't take the file before for a section that %s", (_name, next) => {
    const sourceMap = JSON.stringify({
      version: 3,
      sections: [at(0, 0, map("AAAA")), ...next],
    });
    const index = loadIndex(
      buildIndex({ minifiedSource: "a();b(); c();", sourceMap }),
    );
    expect(
      [1, 4, 5, 9, 10].map(
        (column) => resolvePosition(index, 1, column)?.source,
      ),
    ).toEqual(["a.ts", "a.ts", undefined, undefined, "b.ts"]);
  });

  it("skips an ignored source that its section doesn't have", () => {
    const sections = [
      at(0, 0, map("AAAA", { ignoreList: [-1, 0, 1] })),
      at(1, 0, map("AAAA", { sources: ["b.ts"] })),
    ];
    expect(flattenSections(sections).ignoreList).toEqual([0]);
  });

  it("sorts sections that are out of order", () => {
    const first = at(0, 0, map("AAAA"));
    const second = at(0, 9, map("AAAA", { sources: ["b.ts"] }));
    const third = at(1, 0, map("AAAA", { sources: ["c.ts"] }));
    expect(flattenSections([third, second, first])).toEqual(
      flattenSections([first, second, third]),
    );
  });

  it("takes as many mappings as a map without sections", () => {
    const sections = Array.from({ length: 10_001 }, (_section, line) =>
      at(
        line,
        0,
        map(Array.from({ length: 99 }, () => "CAAAA").join(), {
          sources: ["a.ts", "b.ts"],
          names: Array.from({ length: 11 }, () => "a"),
        }),
      ),
    );
    const flat = flattenSections(sections);
    expect(flat.sources).toHaveLength(20_002);
    expect(flat.names).toHaveLength(110_011);
    expect(flat.mappings.split(/[,;]/u)).toHaveLength(990_099);
  });

  it("reads sections in sections, up to where the outer one ends", () => {
    const first = map("AAAA", { sources: ["b.ts"] });
    const second = map("AAAA,UAAA;AAAA", { sources: ["c.ts"] });
    const third = map("AAAA", { sources: ["d.ts"] });
    expect(
      flattenSections([
        at(2, 4, {
          version: 3,
          sections: [at(1, 7, second), at(0, 3, first)],
        }),
        at(3, 9, third),
      ]),
    ).toEqual(
      flattenSections([at(2, 7, first), at(3, 7, second), at(3, 9, third)]),
    );
  });

  it("takes null for a list that isn't there", () => {
    expect(
      flattenSections([
        at(0, 0, map("AAAA", { names: null, ignoreList: null })),
      ]),
    ).toMatchObject({ names: [], ignoreList: [] });
    const sourceMap = JSON.stringify(map("AAAA", { sections: null }));
    const index = loadIndex(buildIndex({ minifiedSource: "a()", sourceMap }));
    expect(resolvePosition(index, 1, 1)?.source).toBe("a.ts");
  });

  it("accepts a map without sections in its list", () => {
    expect(flattenSections([]).mappings).toBe("");
  });

  it.each([
    ["not a list", 5, "aren't valid"],
    [
      "a source of the next section",
      [at(0, 0, map("ACAA")), at(1, 0, map("AAAA"))],
      "uses source 1, but it has 1",
    ],
    [
      "a name of the next section",
      [at(0, 0, map("AAAAA")), at(1, 0, map("AAAAA", { names: ["b"] }))],
      "uses name 0, but it has 0",
    ],
    [
      "a far line",
      [at(10_000_000, 0, map("AAAA"))],
      "more than 1000000 mappings",
    ],
    ["a negative line", [at(-1, 0, map("AAAA"))], "aren't valid"],
    ["a map in a string", [at(0, 0, "{}")], "aren't valid"],
    [
      "too many mappings in all",
      Array.from({ length: 11 }, (_section, line) =>
        at(line, 0, map("AAAA,".repeat(100_000))),
      ),
      "more than 1000000 mappings",
    ],
  ])("refuses %s", (_name, sections, message) => {
    expect(() => flattenSections(sections)).toThrow(message);
  });
});
