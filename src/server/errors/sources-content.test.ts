import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";

import { symbolSet } from "../testing/test-bundle.ts";
import { withoutSourcesContent } from "./sources-content.ts";
import { readSourceAndMap } from "./symbol-data.ts";
import { buildIndex, loadIndex, resolvePosition } from "./symbol-index.ts";

const SCRIPT = "function a(){b()}";
const TEXT = 'const text = "\\"sourcesContent\\":[]"; // ]}, € \\\\\n\\';
const MAP = {
  version: 3,
  sources: ["src/cart.ts", '"sourcesContent":[1]', "sourcesContent"],
  names: ["sourcesContent", "addPrice"],
  mappings: "AAAA,SACE",
};
const NESTED = { version: 3, sections: [{ offset: { line: 0, column: 0 } }] };
const nested = (map: unknown) => ({
  ...NESTED,
  sections: [{ ...NESTED.sections[0], map }],
});

const textOf = (map: string): string =>
  new TextDecoder().decode(
    withoutSourcesContent(new TextEncoder().encode(map)),
  );

const read = (map: string) => readSourceAndMap(symbolSet(SCRIPT, map));

const built = (map: string) =>
  Result.try({
    try: () => loadIndex(buildIndex(Result.getOrThrow(read(map)))),
    catch: String,
  });

describe("a source map without its sources' text", () => {
  it.each([
    ["last", { ...MAP, sourcesContent: [TEXT, null, ""] }, MAP],
    ["first", { sourcesContent: [null, TEXT], ...MAP }, MAP],
    ["empty", { sourcesContent: [], ...MAP }, MAP],
    [
      "in nested sections",
      nested(nested({ sourcesContent: [TEXT], ...MAP })),
      nested(nested(MAP)),
    ],
  ])("keeps everything else, with the text %s", (_where, sent, kept) => {
    for (const indent of [0, 2]) {
      const text = textOf(JSON.stringify(sent, null, indent));
      expect(text).not.toContain("const text");
      expect(
        JSON.parse(text, (key, value: unknown) =>
          key === "sourcesContent" ? undefined : value,
        ),
      ).toEqual(kept);
    }
  });

  it("names the function and the line", () => {
    const index = Result.getOrThrow(
      built(JSON.stringify({ ...MAP, sourcesContent: [TEXT] })),
    );
    expect(resolvePosition(index, 1, 13)).toMatchObject({
      source: "src/cart.ts",
      line: 2,
      name: "a",
    });
  });

  it("refuses more than 8 MiB before decoding it, as 10 MiB filled 128 MB of memory", () => {
    const limit = 8 * 1024 * 1024;
    const text = `{"sourcesContent":["${"x".repeat(limit)}"],"names":["`;
    const kept = `{"sourcesContent":null,"names":["`;
    const names = "x".repeat(limit - kept.length - 3);
    expect(Result.merge(read(`${text}${names}"]}`))).toMatchObject({
      sourceMap: `${kept}${names}"]}`,
    });
    expect(Result.merge(read(`${text}${names}x"]}`))).toMatchObject({
      message:
        "the source map is larger than 8388608 bytes without its sources' text",
    });
  });

  it("refuses a map that is cut anywhere", () => {
    const whole = JSON.stringify({
      sourcesContent: [TEXT, null],
      ...MAP,
    });
    expect(Result.isSuccess(built(whole))).toBe(true);
    for (let end = 0; end < whole.length; end += 1) {
      expect(Result.isFailure(built(whole.slice(0, end)))).toBe(true);
    }
  });

  it.each(['["a"', '["a" "b"]', '["a",]', '["a"}', "[nul]", '["a"]]'])(
    "refuses a map with %s for its sources' text",
    (text) => {
      const map = `{"sourcesContent":${text},${JSON.stringify(MAP).slice(1)}`;
      expect(Result.isFailure(built(map))).toBe(true);
    },
  );
});
