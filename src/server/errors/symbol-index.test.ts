import { NodeServices } from "@effect/platform-node";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Result } from "effect";

import type { StackFrame } from "../testing/test-bundle.ts";
import {
  CheckoutBundle,
  checkoutBundleLayer,
  symbolSet,
} from "../testing/test-bundle.ts";
import { readSourceAndMap, SymbolDataError } from "./symbol-data.ts";
import {
  buildIndex,
  loadIndex,
  parseIndex,
  resolvePosition,
} from "./symbol-index.ts";

const checkout = checkoutBundleLayer("openhawk-symbols-").pipe(
  Layer.provide(NodeServices.layer),
);

const EMPTY_MAP = JSON.stringify({
  version: 3,
  sources: [],
  names: [],
  mappings: "",
});

const indexOf = (bytes: Uint8Array) => {
  const index = parseIndex(
    JSON.stringify(buildIndex(Result.getOrThrow(readSourceAndMap(bytes)))),
  );
  if (Option.isNone(index)) {
    throw new Error("the index didn't round-trip");
  }
  return index.value;
};

const withoutText = (map: string): string => {
  const parsed: unknown = JSON.parse(map);
  return JSON.stringify(parsed, (key, value: unknown) =>
    key === "sourcesContent" ? null : value,
  );
};

const resolveAll = (frames: readonly StackFrame[], bytes: Uint8Array) => {
  const index = indexOf(bytes);
  return frames.map((frame) =>
    resolvePosition(index, frame.lineno, frame.colno),
  );
};

layer(checkout)((it) => {
  describe("symbol sets", () => {
    it.effect(
      "reads the minified source and its map from a zstd symbol set",
      () =>
        Effect.gen(function* test() {
          const { bundle } = yield* CheckoutBundle;
          const symbols = yield* Effect.fromResult(
            readSourceAndMap(symbolSet(bundle.script, bundle.map)),
          );
          expect(symbols).toEqual({
            minifiedSource: bundle.script,
            sourceMap: withoutText(bundle.map),
          });
        }),
    );

    it.effect("reads uncompressed and version 1 symbol sets too", () =>
      Effect.gen(function* test() {
        for (const options of [{ compression: 0 }, { version: 1 }] as const) {
          const symbols = yield* Effect.fromResult(
            readSourceAndMap(symbolSet("a", "{}", options)),
          );
          expect(symbols.sourceMap).toBe("{}");
        }
      }),
    );

    it.effect(
      "refuses bytes that aren't a symbol set, or that are cut short",
      () =>
        Effect.gen(function* test() {
          const { bundle } = yield* CheckoutBundle;
          const whole = symbolSet(bundle.script, bundle.map, {
            compression: 0,
          });
          for (const bytes of [
            new TextEncoder().encode("not a symbol set at all, sorry"),
            whole.subarray(0, -3),
          ]) {
            expect(Result.merge(readSourceAndMap(bytes))).toBeInstanceOf(
              SymbolDataError,
            );
          }
        }),
    );

    it("refuses a symbol set that decompresses past the size limit", () => {
      const big = symbolSet("x".repeat(100_000), "{}");
      const refusal = Result.merge(readSourceAndMap(big, 50_000));
      expect(refusal).toBeInstanceOf(SymbolDataError);
      expect(refusal instanceof SymbolDataError ? refusal.message : "").toMatch(
        /larger than/u,
      );
    });
  });

  describe("resolving minified frames", () => {
    it.effect(
      "throws from minified functions, so the frames need resolving",
      () =>
        Effect.gen(function* test() {
          const { frames } = yield* CheckoutBundle;
          expect(frames.map((frame) => frame.function)).not.toContain(
            "priceWithTax",
          );
          expect(frames.length).toBeGreaterThanOrEqual(4);
        }),
    );

    it.effect(
      "maps each frame to its original file, line, column and enclosing function",
      () =>
        Effect.gen(function* test() {
          const { bundle, frames } = yield* CheckoutBundle;
          const resolved = resolveAll(
            frames,
            symbolSet(bundle.script, bundle.map),
          );
          expect(resolved.slice(0, 4)).toEqual([
            {
              source: "../src/checkout.ts",
              line: 15,
              column: 15,
              name: "priceWithTax",
              ignored: false,
            },
            {
              source: "../src/checkout.ts",
              line: 8,
              column: 14,
              name: "totalOf",
              ignored: false,
            },
            {
              source: "../src/checkout.ts",
              line: 22,
              column: 12,
              name: "Register.ring",
              ignored: false,
            },
            {
              source: "../src/checkout.ts",
              line: 26,
              column: 66,
              name: "e.checkout",
              ignored: false,
            },
          ]);
        }),
    );

    it.effect(
      "names the enclosing function, not the identifier at the position",
      () =>
        Effect.gen(function* test() {
          const { bundle, frames } = yield* CheckoutBundle;
          const [, caller] = resolveAll(
            frames,
            symbolSet(bundle.script, bundle.map),
          );
          expect(caller?.name).toBe("totalOf");
        }),
    );

    it.effect("resolves nothing for a position outside the map", () =>
      Effect.gen(function* test() {
        const { bundle } = yield* CheckoutBundle;
        const index = indexOf(symbolSet(bundle.script, bundle.map));
        expect(resolvePosition(index, 400, 1)).toBeUndefined();
        expect(resolvePosition(index, 0, 0)).toBeUndefined();
      }),
    );

    it.effect("marks sources the map lists as ignored", () =>
      Effect.gen(function* test() {
        const { bundle, frames } = yield* CheckoutBundle;
        const map: unknown = JSON.parse(bundle.map);
        const ignoring = JSON.stringify({
          ...(typeof map === "object" ? map : {}),
          ignoreList: [0],
        });
        const [first] = resolveAll(frames, symbolSet(bundle.script, ignoring));
        expect(first?.ignored).toBe(true);
      }),
    );

    it.effect(
      "still maps lines when the minified source can't be parsed for scopes",
      () =>
        Effect.gen(function* test() {
          const { bundle, frames } = yield* CheckoutBundle;
          const [first] = resolveAll(
            frames,
            symbolSet(`${bundle.script}\n}}} not javascript`, bundle.map),
          );
          expect(first).toMatchObject({ line: 15, name: undefined });
        }),
    );
  });

  it("charges ignored sources and array slots in the index size", () => {
    const stored = {
      version: 2 as const,
      sources: ["a.ts", null, "b.ts"],
      names: [],
      mappings: "",
      ignoreList: [],
      scoped: true,
      dart2js: false,
      scopes: [],
      scopeNames: ["f"],
    };
    const plain = loadIndex(stored).size;
    const ignoring = loadIndex({ ...stored, ignoreList: [0, 2, 7, -1, 2] });
    expect(ignoring.ignored).toEqual(new Set([0, 2]));
    expect(ignoring.size).toBeGreaterThan(plain);
    expect(plain).toBeGreaterThanOrEqual((3 + 1) * 8);
  });

  it("names the innermost open function, passing over closed ones", () => {
    const minifiedSource =
      "function outer(){function first(){one()}function second(){two()}three()}four()";
    const columns = ["one", "two", "three", "four"].map((call) =>
      minifiedSource.indexOf(`${call}(`),
    );
    const index = loadIndex(
      buildIndex({
        minifiedSource,
        sourceMap: JSON.stringify({
          version: 3,
          sources: ["a.ts"],
          names: [],
          mappings: [columns.map((column) => [column, 0, 0, column])],
        }),
      }),
    );
    expect(
      columns.map((column) => resolvePosition(index, 1, column + 1)?.name),
    ).toEqual(["first", "second", "outer", undefined]);
  });

  it("resolves frames after very many closed functions in time", () => {
    const functions = 500_000;
    const index = loadIndex({
      version: 2,
      sources: ["a.ts"],
      names: [],
      mappings: "AAAA,gkh9BAAA",
      ignoreList: [],
      scoped: true,
      dart2js: false,
      scopes: Array.from({ length: functions }, (_unused, at) => [
        0,
        2 * at,
        0,
        2 * at + 1,
        0,
      ]).flat(),
      scopeNames: ["f"],
    });
    const names = Array.from(
      { length: 4000 },
      () => resolvePosition(index, 1, 2 * functions + 1)?.name,
    );
    expect(new Set(names)).toEqual(new Set([undefined]));
  });

  it("names a function beside very many variables in time", () => {
    const names = Array.from({ length: 60_000 }, (_item, at) => `_${at}`);
    const index = loadIndex(
      buildIndex({
        minifiedSource: `let ${names.join()};function pay(){}export{pay,_1}`,
        sourceMap: JSON.stringify({
          version: 3,
          sources: ["a.ts"],
          names: [],
          mappings: "AAAA",
        }),
      }),
    );
    expect(index.scopeNames).toEqual(["pay"]);
  }, 2000);

  it("rebuilds an index that was stored with the names of version 1", () => {
    const stored = buildIndex({ minifiedSource: "", sourceMap: EMPTY_MAP });
    expect(Option.isSome(parseIndex(JSON.stringify(stored)))).toBe(true);
    const old = JSON.stringify({ ...stored, version: 1 });
    expect(Option.isNone(parseIndex(old))).toBe(true);
  });
});
