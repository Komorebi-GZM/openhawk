import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";

import type {
  Build,
  Indexed,
  ScriptBuild,
} from "../testing/symbolicate-builds.ts";
import { Builds, buildsLayer } from "../testing/symbolicate-builds.ts";
import type { StackFrame } from "../testing/test-bundle.ts";
import {
  analyzeException,
  exceptionProperties,
} from "./exception-properties.ts";
import { groupException } from "./fingerprint.test-support.ts";
import { buildIndex, loadIndex } from "./symbol-index.ts";
import type { ChunkLookup } from "./symbolicate.ts";
import { chunkIdsOf, symbolicate } from "./symbolicate.ts";

const nodeBuilds = buildsLayer.pipe(Layer.provide(NodeServices.layer));

const withBuilds = (check: (builds: Builds["Service"]) => void) => () =>
  Effect.map(Builds, check);

const rawFrame = (build: Build, frame: StackFrame, chunkId?: string) => {
  const raw: Record<string, unknown> = {
    platform: "web:javascript",
    filename: `https://shop.test/assets/checkout-${build.chunkId}.js`,
    function: frame.function,
    lineno: frame.lineno,
    colno: frame.colno,
    in_app: true,
  };
  if (chunkId !== undefined) {
    raw["chunk_id"] = chunkId;
  }
  return raw;
};

const exceptionFrom = (build: Build, chunkId?: string) => ({
  $exception_list: [
    {
      type: "RangeError",
      value: "negative price -1",
      stacktrace: {
        type: "raw",
        frames: build.frames
          .toReversed()
          .map((frame) => rawFrame(build, frame, chunkId)),
      },
    },
  ],
});

const throwPosition = (script: string, message: string) => {
  const found = script.indexOf(message);
  const at = found === -1 ? -1 : script.lastIndexOf("throw", found);
  if (at === -1) {
    throw new Error(`no throw for ${message} in the bundle`);
  }
  const before = script.slice(0, at);
  return {
    lineno: before.split("\n").length,
    colno: at - before.lastIndexOf("\n"),
  };
};

const callbackException = (
  build: ScriptBuild,
  message: string,
  minifiedName: string,
) => ({
  $exception_list: [
    {
      type: "RangeError",
      value: message,
      stacktrace: {
        type: "raw",
        frames: [
          {
            platform: "web:javascript",
            filename: `https://shop.test/assets/${build.chunkId}.js`,
            function: minifiedName,
            ...throwPosition(build.script, message),
            in_app: true,
            chunk_id: build.chunkId,
          },
        ],
      },
    },
  ],
});

const lookupOf =
  (...builds: Indexed[]): ChunkLookup =>
  (chunkId) =>
    builds.find((build) => build.chunkId === chunkId)?.index ??
    `No source map uploaded for chunk ${chunkId}`;

const framesOf = (properties: Readonly<Record<string, unknown>>): unknown =>
  properties["$exception_list"];

const firstFrames = (
  properties: Readonly<Record<string, unknown>>,
): readonly unknown[] => {
  const [exception]: unknown[] = [framesOf(properties)].flat();
  const stacktrace: unknown =
    typeof exception === "object" &&
    exception !== null &&
    "stacktrace" in exception
      ? exception.stacktrace
      : undefined;
  const frames: unknown =
    typeof stacktrace === "object" &&
    stacktrace !== null &&
    "frames" in stacktrace
      ? stacktrace.frames
      : undefined;
  const list: readonly unknown[] = Array.isArray(frames) ? frames : [];
  return list;
};

layer(nodeBuilds)("symbolicating an exception", (it) => {
  it.effect(
    "lists the chunk ids its frames came from",
    withBuilds(({ first }) => {
      expect(chunkIdsOf(exceptionFrom(first, "chunk-1"))).toEqual(["chunk-1"]);
      expect(chunkIdsOf(exceptionFrom(first))).toEqual([]);
    }),
  );

  it.effect(
    "adds the original file, line, column and function to each frame, and keeps the raw ones",
    withBuilds(({ first }) => {
      const resolved = symbolicate(
        exceptionFrom(first, "chunk-1"),
        lookupOf(first),
      );
      expect(firstFrames(resolved)).toContainEqual({
        platform: "web:javascript",
        filename: "https://shop.test/assets/checkout-chunk-1.js",
        function: first.frames[0]?.function,
        lineno: first.frames[0]?.lineno,
        colno: first.frames[0]?.colno,
        chunk_id: "chunk-1",
        resolved: true,
        source: "../src/checkout.ts",
        line: 15,
        column: 15,
        resolved_name: "priceWithTax",
        in_app: true,
      });
    }),
  );

  it.effect(
    "says why a frame wasn't resolved when its chunk has no source map",
    withBuilds(({ first }) => {
      const resolved = symbolicate(
        exceptionFrom(first, "chunk-9"),
        lookupOf(first),
      );
      expect(JSON.stringify(framesOf(resolved))).toContain(
        '"resolved":false,"resolve_failure":"No source map uploaded for chunk chunk-9"',
      );
    }),
  );

  it.effect(
    "keeps a frame it already resolved or marked, and resolves one sent with resolved false",
    withBuilds(({ first }) => {
      const resolved = symbolicate(
        exceptionFrom(first, "chunk-1"),
        lookupOf(first),
      );
      expect(symbolicate(resolved, () => "not used")).toEqual(resolved);
      const marked = symbolicate(exceptionFrom(first, "chunk-9"), lookupOf());
      expect(symbolicate(marked, lookupOf(first))).toEqual(marked);

      const sent = {
        $exception_list: [
          {
            stacktrace: {
              frames: [
                {
                  ...rawFrame(
                    first,
                    first.frames[0] ?? { function: "", lineno: 0, colno: 0 },
                    "chunk-1",
                  ),
                  resolved: false,
                },
              ],
            },
          },
        ],
      };
      expect(firstFrames(symbolicate(sent, lookupOf(first)))).toContainEqual(
        expect.objectContaining({
          resolved: true,
          resolved_name: "priceWithTax",
        }),
      );
    }),
  );

  it.effect(
    "leaves frames without a chunk id untouched",
    withBuilds(({ first }) => {
      const raw = exceptionFrom(first);
      expect(symbolicate(raw, lookupOf(first))).toBe(raw);
    }),
  );

  it.effect(
    "reports original sources and function names in the exception properties",
    withBuilds(({ first }) => {
      const resolved = symbolicate(
        exceptionFrom(first, "chunk-1"),
        lookupOf(first),
      );
      const properties = exceptionProperties(resolved);
      expect(properties.$exception_sources).toEqual(["../src/checkout.ts"]);
      expect(properties.$exception_functions).toEqual(
        expect.arrayContaining(["priceWithTax", "totalOf", "Register.ring"]),
      );
    }),
  );
});

layer(nodeBuilds)("grouping symbolicated exceptions", (it) => {
  it.effect(
    "puts the same error from two builds in one issue once both are resolved",
    () =>
      Effect.gen(function* test() {
        const { first, second } = yield* Builds;
        const lookup = lookupOf(first, second);
        const rawFirst = exceptionFrom(first, "chunk-1");
        const rawSecond = exceptionFrom(second, "chunk-2");
        const before = yield* analyzeException(
          symbolicate(rawFirst, lookup),
          rawFirst,
        );
        const after = yield* analyzeException(
          symbolicate(rawSecond, lookup),
          rawSecond,
        );
        expect(before.group?.fingerprint).toBe(
          (yield* groupException(symbolicate(rawFirst, lookup))).fingerprint,
        );
        expect(after.group?.fingerprint).toBe(before.group?.fingerprint);
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect(
    "splits the same error across builds when the frames stay minified",
    () =>
      Effect.gen(function* test() {
        const { first, second } = yield* Builds;
        const before = yield* groupException(exceptionFrom(first));
        const after = yield* groupException(exceptionFrom(second));
        expect(after.fingerprint).not.toBe(before.fingerprint);
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("records that resolved function names were used", () =>
    Effect.gen(function* test() {
      const { first } = yield* Builds;
      const { record } = yield* groupException(
        symbolicate(exceptionFrom(first, "chunk-1"), lookupOf(first)),
      );
      expect(record).toContainEqual(
        expect.objectContaining({
          type: "frame",
          pieces: ["Source file name", "Resolved function name"],
        }),
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect(
    "groups unnamed callbacks of a file under one name, as PostHog does",
    () =>
      Effect.gen(function* test() {
        const { anonymous, anonymousNext } = yield* Builds;
        const lookup = lookupOf(anonymous, anonymousNext);
        const negative = yield* groupException(
          symbolicate(
            callbackException(anonymous, "negative price", "e"),
            lookup,
          ),
        );
        const tooHigh = yield* groupException(
          symbolicate(
            callbackException(anonymous, "price too high", "e"),
            lookup,
          ),
        );
        const negativeNext = yield* groupException(
          symbolicate(
            callbackException(anonymousNext, "negative price", "t"),
            lookup,
          ),
        );
        expect(tooHigh.fingerprint).toBe(negative.fingerprint);
        expect(negativeNext.fingerprint).toBe(negative.fingerprint);
        expect(negative.record).toContainEqual(
          expect.objectContaining({
            type: "frame",
            pieces: ["Source file name", "Resolved function name"],
          }),
        );
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect(
    "leaves unnamed callbacks without a resolved name",
    withBuilds(({ anonymous }) => {
      const [frame] = firstFrames(
        symbolicate(
          callbackException(anonymous, "negative price", "e"),
          lookupOf(anonymous),
        ),
      );
      expect(frame).toMatchObject({
        resolved: true,
        source: "../src/checkout.ts",
      });
      expect(frame).not.toHaveProperty("resolved_name");
    }),
  );

  it.effect("keeps the fingerprint of frames whose source map is missing", () =>
    Effect.gen(function* test() {
      const { first, second } = yield* Builds;
      const raw = exceptionFrom(first, "chunk-9");
      const unresolved = symbolicate(raw, lookupOf(second));
      expect(yield* groupException(unresolved)).toEqual(
        yield* groupException(raw),
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it("cleans NUL and lone surrogates in source map strings", () => {
    const index = loadIndex(
      buildIndex({
        minifiedSource: "x",
        sourceMap: JSON.stringify({
          version: 3,
          sources: ["src/a\u0000\uD800.ts"],
          names: ["fn\u0000"],
          mappings: "AAAAA",
        }),
      }),
    );
    const resolved = symbolicate(
      {
        $exception_list: [
          {
            stacktrace: {
              frames: [{ chunk_id: "c", lineno: 1, colno: 1 }],
            },
          },
        ],
      },
      () => index,
    );
    const text = JSON.stringify(resolved);
    expect(text).toContain('"resolved":true');
    expect(text).toContain("\uFFFD");
    expect(text).not.toMatch(/\\u0000|\\ud800/iu);
  });

  it("looks up only the crash end of the first exceptions", () => {
    const list = Array.from({ length: 11 }, (_exception, exception) => ({
      stacktrace: {
        frames: Array.from({ length: 101 }, (_frame, index) => ({
          chunk_id: `${exception}-${index}`,
          lineno: 1,
          colno: 1,
        })),
      },
    }));
    const asked: string[] = [];
    symbolicate({ $exception_list: list }, (chunkId) => {
      asked.push(chunkId);
      return "none";
    });
    expect(asked).toHaveLength(1000);
    expect(chunkIdsOf({ $exception_list: list })).toEqual(asked.toReversed());
    expect(asked).not.toContain("0-0");
    expect(asked).toContain("9-100");
  });
});
