import { describe, expect, it } from "@effect/vitest";

import type { Mappings } from "./mappings.ts";
import {
  decodeMappings,
  fieldOf,
  MappingsError,
  NAME,
  ORIGINAL_COLUMN,
  ORIGINAL_LINE,
  segmentAt,
  SOURCE,
} from "./mappings.ts";

const originalAt = (mappings: Mappings, line: number, column: number) => {
  const segment = segmentAt(mappings, line, column);
  return segment === undefined
    ? undefined
    : {
        source: fieldOf(mappings, segment, SOURCE),
        line: fieldOf(mappings, segment, ORIGINAL_LINE),
        column: fieldOf(mappings, segment, ORIGINAL_COLUMN),
        name: fieldOf(mappings, segment, NAME),
      };
};

describe("source map mappings", () => {
  it("finds the original position of the nearest mapping at or before a generated column", () => {
    const mappings = decodeMappings("AAAA,IAACA;AACE,G");
    expect(originalAt(mappings, 0, 0)).toEqual({
      source: 0,
      line: 0,
      column: 0,
      name: undefined,
    });
    expect(originalAt(mappings, 0, 9)).toEqual({
      source: 0,
      line: 0,
      column: 1,
      name: 0,
    });
    expect(originalAt(mappings, 1, 2)).toEqual({
      source: 0,
      line: 1,
      column: 3,
      name: undefined,
    });
  });

  it("knows a generated column that maps to no source", () => {
    const mappings = decodeMappings("AAAA,IAACA;AACE,G");
    expect(originalAt(mappings, 1, 3)?.source).toBeUndefined();
    expect(originalAt(mappings, 2, 0)).toBeUndefined();
    expect(decodeMappings("EAAA").lineStarts).toHaveLength(2);
    expect(originalAt(decodeMappings("EAAA"), 0, 1)).toBeUndefined();
  });

  it("follows negative offsets and lines whose segments are out of order", () => {
    const mappings = decodeMappings("AAEE;IAAD,HAAD");
    expect(originalAt(mappings, 1, 0)).toBeUndefined();
    expect(originalAt(mappings, 1, 1)).toMatchObject({ line: 2, column: 0 });
    expect(originalAt(mappings, 1, 5)).toMatchObject({ line: 2, column: 1 });
  });

  it("picks the first of several mappings at the same column", () => {
    const mappings = decodeMappings("AAAA,AAAC,EAAC");
    expect(originalAt(mappings, 0, 0)).toMatchObject({ column: 0 });
    expect(originalAt(mappings, 0, 1)).toMatchObject({ column: 1 });
  });

  it("refuses mappings that aren't base64 VLQ, or segments of the wrong size", () => {
    expect(() => decodeMappings("AA!A")).toThrow(MappingsError);
    expect(() => decodeMappings("AA")).toThrow(/2 fields/u);
  });

  it("refuses more mappings than a Worker can hold", () => {
    expect(() => decodeMappings("AAAA,CAAC,CAAC", 2)).toThrow(
      /more than 2 mappings/u,
    );
    expect(decodeMappings("AAAA,CAAC", 2).segments).toHaveLength(10);
  });
});

it("requires a separator after a complete mapping", () => {
  expect(() => decodeMappings("AAAAAA")).toThrow(MappingsError);
});
