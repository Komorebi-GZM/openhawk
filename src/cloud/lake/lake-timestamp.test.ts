import { describe, expect, it } from "@effect/vitest";

import { normalizeLakeTimestamp } from "./lake-timestamp.ts";

describe("normalizeLakeTimestamp", () => {
  it("gives the millisecond UTC form for each timestamp R2 SQL returns", () => {
    expect(normalizeLakeTimestamp("2026-12-11T10:00:07Z")).toBe(
      "2026-12-11T10:00:07.000Z",
    );
    expect(normalizeLakeTimestamp("2026-12-11 10:00:07.123456")).toBe(
      "2026-12-11T10:00:07.123Z",
    );
    expect(normalizeLakeTimestamp("2026-12-11T10:00:07.5+00:00")).toBe(
      "2026-12-11T10:00:07.500Z",
    );
    expect(normalizeLakeTimestamp("2026-12-11T12:00:07.000+02:00")).toBe(
      "2026-12-11T10:00:07.000Z",
    );
    expect(normalizeLakeTimestamp("2026-12-11T10:00:07.000Z")).toBe(
      "2026-12-11T10:00:07.000Z",
    );
    expect(normalizeLakeTimestamp("yesterday")).toBeNull();
  });

  it("accepts every offset form R2 SQL may print, and refuses the rest", () => {
    expect(normalizeLakeTimestamp("2026-12-09 00:00:00+00")).toBe(
      "2026-12-09T00:00:00.000Z",
    );
    expect(normalizeLakeTimestamp("2026-12-09 02:00:00.25+02")).toBe(
      "2026-12-09T00:00:00.250Z",
    );
    expect(normalizeLakeTimestamp("2026-12-09T05:30:00-0530")).toBe(
      "2026-12-09T11:00:00.000Z",
    );
    expect(normalizeLakeTimestamp("2026-12-09T00:00:00.000000+00:00")).toBe(
      "2026-12-09T00:00:00.000Z",
    );
    expect(normalizeLakeTimestamp("2026-12-09 00:00:00.000000Z")).toBe(
      "2026-12-09T00:00:00.000Z",
    );
    for (const bad of [
      "2026-12-09 00:00:00+0",
      "2026-12-09 00:00:00+000",
      "2026-12-09 00:00:00+00:0",
      "2026-12-09 00:00:00 UTC",
      "2026-12-09",
      "2026-13-09 00:00:00Z",
      "",
    ]) {
      expect(normalizeLakeTimestamp(bad)).toBeNull();
    }
  });
});
