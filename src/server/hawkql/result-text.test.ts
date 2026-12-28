import { describe, expect, it } from "@effect/vitest";

import { fullText, previewText } from "./result-text.ts";

const LIMIT = 40_000;

const linesOf = (text: string) => text.split("\n");

describe.each([
  ["fullText", fullText],
  ["previewText", previewText],
])("%s", (_name, format) => {
  it("writes the column names, then one line per row", () => {
    expect(
      format({
        columns: ["event", "total"],
        results: [
          ["signup", 3],
          ["$pageview", 1.5],
        ],
      }),
    ).toBe('["event","total"]\n["signup",3]\n["$pageview",1.5]');
  });

  it("tells NULL from empty text and from text that spells null", () => {
    expect(
      format({ columns: ["a", "b", "c"], results: [[null, "", "null"]] }),
    ).toBe('["a","b","c"]\n[null,"","null"]');
  });

  it("keeps separators, quotes and line breaks inside their value", () => {
    expect(
      format({
        columns: ["a\nb", "c"],
        results: [['x","y', "one\r\n[2]"]],
      }),
    ).toBe(
      String.raw`["a\nb","c"]
["x\",\"y","one\r\n[2]"]`,
    );
  });

  it("escapes the line breaks that JSON allows in text", () => {
    expect(format({ columns: ["a"], results: [["1\u00852\u20283\u20294"]] }))
      .toBe(String.raw`["a"]
["1\u00852\u20283\u20294"]`);
  });

  it("writes only the column names when there are no rows", () => {
    expect(format({ columns: ["event"], results: [] })).toBe('["event"]');
  });

  it("writes empty lists when there are no columns", () => {
    expect(format({ columns: [], results: [[]] })).toBe("[]\n[]");
  });
});

describe("previewText", () => {
  it("shortens a value over 400 characters and says how to see it", () => {
    const [, row, note, ...rest] = linesOf(
      previewText({
        columns: ["whole", "long"],
        results: [["a".repeat(400), "b".repeat(401)]],
      }),
    );
    expect(row).toBe(
      `["${"a".repeat(400)}","${"b".repeat(400)}" (first 400 of 401 characters)]`,
    );
    expect(note).toContain("1 of 1 returned rows");
    expect(note).toContain("truncate: false");
    expect(rest).toEqual([]);
  });

  it.each([
    ["an emoji", "\u{1F600}"],
    ["a family emoji", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
    ["a letter with a combining accent", "e\u0301"],
  ])("leaves out %s that crosses the limit", (_name, character) => {
    const text = `${"a".repeat(399)}${character}${"b".repeat(9)}`;
    expect(
      linesOf(previewText({ columns: ["text"], results: [[text]] }))[1],
    ).toBe(
      `["${"a".repeat(399)}" (first 399 of ${408 + character.length} characters)]`,
    );
  });

  it("keeps the first whole rows that fit, and counts them", () => {
    const results = Array.from({ length: 500 }, (_value, index) => [
      index,
      "x".repeat(300),
    ]);
    const text = previewText({ columns: ["n", "text"], results });
    const lines = linesOf(text);
    const rows = lines.slice(1, -1);
    expect(text.length).toBeLessThanOrEqual(LIMIT);
    expect(text.length).toBeGreaterThan(LIMIT - 1000);
    expect(rows.map((row): unknown => JSON.parse(row))).toEqual(
      results.slice(0, rows.length),
    );
    expect(lines.at(-1)).toContain(`${rows.length} of 500 returned rows`);
  });

  it("stops at a row that is too big, even if a later one would fit", () => {
    const text = previewText({
      columns: ["text"],
      results: [
        ["first"],
        Array.from({ length: 200 }, () => "x".repeat(400)),
        ["last"],
      ],
    });
    expect(linesOf(text)).toEqual([
      '["text"]',
      '["first"]',
      expect.stringContaining("1 of 3 returned rows"),
    ]);
  });

  it("counts escaped text at its written length", () => {
    const text = previewText({
      columns: ["text"],
      results: Array.from({ length: 100 }, () => ["\u0001".repeat(400)]),
    });
    expect(text.length).toBeLessThanOrEqual(LIMIT);
  });

  it("leaves out a header that is too big, and says so", () => {
    const text = previewText({
      columns: Array.from({ length: 200 }, () => "c".repeat(400)),
      results: [["row"]],
    });
    expect(linesOf(text)).toHaveLength(1);
    expect(text).toContain("no column names");
    expect(text).toContain("0 of 1 returned rows");
    expect(text).toContain("truncate: false");
  });
});

it("leaves nothing out of the full text", () => {
  const results = Array.from({ length: 200 }, (_value, index) => [
    index,
    "x".repeat(1000),
  ]);
  const [header, ...rows] = linesOf(
    fullText({ columns: ["n", "text"], results }),
  );
  expect(header).toBe('["n","text"]');
  expect(rows.map((row): unknown => JSON.parse(row))).toEqual(results);
});
