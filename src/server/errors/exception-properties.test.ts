import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import {
  analyzeException,
  exceptionProperties,
} from "./exception-properties.ts";
import { groupException } from "./fingerprint.test-support.ts";
import { rawFrameId } from "./fingerprint.ts";
import { GroupingCache } from "./grouping-cache.ts";
import { chunkIdsOf, symbolicate } from "./symbolicate.ts";

const frame = (
  fn: string,
  file: string,
  extra: Record<string, unknown> = {},
) => ({
  platform: "web:javascript",
  filename: file,
  function: fn,
  lineno: 1,
  colno: 120,
  in_app: true,
  ...extra,
});

const APP = "https://app.test/assets/index-a1b2.js";

describe("exceptionProperties", () => {
  it("lists unique types, values, in-app sources and functions in order", () => {
    expect(
      exceptionProperties({
        $exception_list: [
          {
            type: "TypeError",
            value: "x is undefined",
            mechanism: { handled: true, type: "generic" },
            stacktrace: {
              type: "raw",
              frames: [
                frame("load", APP),
                frame("load", APP),
                frame("lib", "https://cdn.test/vendor.js", { in_app: false }),
                frame("render", "https://app.test/assets/view.js:4:2"),
              ],
            },
          },
          { type: "Error", value: "wrapped" },
          { type: "TypeError", value: "x is undefined" },
        ],
      }),
    ).toEqual({
      $exception_types: ["TypeError", "Error"],
      $exception_values: ["x is undefined", "wrapped"],
      $exception_sources: ["/assets/index-a1b2.js", "/assets/view.js"],
      $exception_functions: ["load", "render"],
      $exception_handled: true,
    });
  });

  it("drops minified names (past column 300) and non-http sources", () => {
    const result = exceptionProperties({
      $exception_list: [
        {
          type: "Error",
          value: "boom",
          stacktrace: {
            frames: [
              frame("a", APP, { colno: 4000 }),
              frame("b", "webpack://app/src/x.js"),
              frame("c", APP, { lineno: undefined, colno: undefined }),
              frame("d", "<anonymous>", { lineno: undefined }),
            ],
          },
        },
      ],
    });
    expect(result.$exception_functions).toEqual(["c"]);
    expect(result.$exception_sources).toEqual(["/assets/index-a1b2.js"]);
  });

  it("counts frames with no in_app as in app, and keeps other platforms' names", () => {
    const result = exceptionProperties({
      $exception_list: [
        {
          type: "ValueError",
          value: "bad",
          stacktrace: {
            frames: [
              {
                platform: "python",
                filename: "app/views.py",
                function: "index",
              },
            ],
          },
        },
      ],
    });
    expect(result.$exception_sources).toEqual(["app/views.py"]);
    expect(result.$exception_functions).toEqual(["index"]);
    expect(result.$exception_handled).toBe(false);
  });

  it("reads the flat properties of old SDKs", () => {
    expect(
      exceptionProperties({
        $exception_type: "Error",
        $exception_message: "old",
      }),
    ).toMatchObject({
      $exception_types: ["Error"],
      $exception_values: ["old"],
      $exception_sources: [],
      $exception_functions: [],
      $exception_handled: false,
    });
  });
});

describe("fingerprint record", () => {
  it.effect("names what was hashed, as cymbal records it", () =>
    Effect.gen(function* test() {
      const app = frame("load", APP);
      const lib = frame("lib", APP, { in_app: false });
      const { record } = yield* groupException({
        $exception_list: [
          {
            id: "e1",
            type: "TypeError",
            value: "x",
            stacktrace: { frames: [app, lib] },
          },
          { type: "Error", value: "no stack" },
        ],
      });
      expect(record).toEqual([
        { type: "exception", id: "e1", pieces: ["Exception Type"] },
        {
          type: "frame",
          raw_id: yield* rawFrameId(app),
          pieces: ["Source file name", "Resolved function name"],
        },
        {
          type: "frame",
          raw_id: yield* rawFrameId(lib),
          pieces: ["Source file name", "Resolved function name"],
        },
        {
          type: "exception",
          id: null,
          pieces: ["Exception Type", "Exception Message"],
        },
      ]);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("is manual for a fingerprint the client chose", () =>
    Effect.gen(function* test() {
      const { record } = yield* groupException({
        $exception_fingerprint: "mine",
      });
      expect(record).toEqual([{ type: "manual" }]);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect(
    "ids a frame like cymbal: SHA-512 of function, line, column, file",
    () =>
      Effect.gen(function* test() {
        const expected = yield* Digest.Digest.use((digest) =>
          digest.digestHex(
            Digest.sha512,
            new TextEncoder().encode(`load1120${APP}`),
          ),
        );
        expect(yield* rawFrameId(frame("load", APP))).toBe(`${expected}/0`);
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});

const mappedTo = (
  raw: ReturnType<typeof frame>,
  source: string,
  name: string,
) => ({
  ...raw,
  resolved: true,
  source,
  line: 4,
  column: 7,
  resolved_name: name,
  in_app: !source.includes("node_modules"),
});

const groupOf = (...stacks: (readonly object[])[]) => {
  const list = stacks.map((frames) => ({
    type: "TypeError",
    stacktrace: { type: "raw", frames },
  }));
  const submitted = stacks.map((frames) => ({
    type: "TypeError",
    stacktrace: {
      type: "raw",
      frames: frames.map((sent) => ({ ...sent, resolved: undefined })),
    },
  }));
  return Effect.map(
    analyzeException({ $exception_list: list }, { $exception_list: submitted }),
    ({ group }) => group?.fingerprint,
  ).pipe(Effect.provide(Digest.layerWebCrypto));
};

const release = (build: string) => {
  const sent = (name: string, chunk = build) =>
    frame(name, `https://app.test/${chunk}.js`, { chunk_id: chunk });
  return {
    app: mappedTo(sent(`${build}1`), "src/cart.ts", "addPrice"),
    react: mappedTo(
      sent(`${build}2`),
      "../node_modules/react-dom/client.js",
      "beginWork",
    ),
    unmappedVendor: frame("Kn", "https://app.test/vendor.js", {
      chunk_id: "vendor",
      resolved: false,
    }),
  };
};
const native = (name: string) =>
  frame(name, "[native code]", { lineno: undefined, colno: undefined });

describe("a stack that isn't mapped in full", () => {
  it.effect("is one issue in two builds", () =>
    Effect.gen(function* () {
      const first = release("a");
      const next = release("b");
      expect(yield* groupOf([native("map"), first.app])).toBe(
        yield* groupOf([native("map"), next.app]),
      );
      expect(yield* groupOf([first.unmappedVendor, first.app])).toBe(
        yield* groupOf([next.unmappedVendor, next.app]),
      );
      expect(yield* groupOf([first.react])).toBe(yield* groupOf([next.react]));
    }),
  );

  it.effect("stays apart when only an unmapped frame differs", () =>
    Effect.gen(function* () {
      const { app } = release("a");
      expect(yield* groupOf([native("map"), app])).not.toBe(
        yield* groupOf([native("sort"), app]),
      );
    }),
  );
});

const library = (name: string, file: string) =>
  frame(name, file, { platform: "node:javascript", in_app: false });

describe("frames outside the app", () => {
  const timer = library("processTimers", "node:internal/timers");
  const database = library("Timeout._onTimeout", "/node_modules/pg/client.js");
  const socket = library("Socket.emit", "node:events");

  it.effect("count when no exception has a frame of the app", () =>
    Effect.gen(function* () {
      expect(yield* groupOf([timer, database])).not.toBe(
        yield* groupOf([timer, socket]),
      );
    }),
  );

  it.effect("count in a cause too", () =>
    Effect.gen(function* () {
      const app = frame("load", APP);
      expect(yield* groupOf([app], [timer, database])).not.toBe(
        yield* groupOf([app], [timer, socket]),
      );
    }),
  );
});

const analyzeUnnamed = (name: string, column: number) => {
  const raw = frame(name, `${name}.js`, { chunk_id: name });
  const props = (entry: typeof raw) => ({
    $exception_list: [
      { type: "TypeError", stacktrace: { type: "raw", frames: [entry] } },
    ],
  });
  return analyzeException(
    props(
      frame(name, `${name}.js`, {
        chunk_id: name,
        resolved: true,
        source: "checkout.ts",
        line: 23,
        column,
        resolved_anonymous: true,
      }),
    ),
    props(raw),
  );
};

it.effect(
  "groups unnamed mapped functions of a file under one name, as PostHog does",
  () =>
    Effect.gen(function* () {
      const first = yield* analyzeUnnamed("a", 11);
      const second = yield* analyzeUnnamed("z", 11);
      const neighbor = yield* analyzeUnnamed("z", 17);
      expect(first.group?.fingerprint).toBeTruthy();
      expect(second.group?.fingerprint).toBe(first.group?.fingerprint);
      expect(neighbor.group?.fingerprint).toBe(first.group?.fingerprint);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
);

const thrown = (...frames: readonly object[]) => ({
  type: "TypeError",
  stacktrace: { type: "raw", frames },
});
const past = {
  frame: (first: object, other: object) => [
    thrown(other, ...Array.from({ length: 99 }, () => native("map")), first),
  ],
  cause: (first: object, other: object) => [
    thrown(first),
    ...Array.from({ length: 9 }, () => thrown(native("map"))),
    thrown(other),
  ],
};
const vendor = (name: string) => frame(name, "v.js", { chunk_id: "v" });
const analyzed = (
  list: readonly object[],
  submitted = list,
  cache = new GroupingCache(),
) =>
  analyzeException(
    { $exception_list: list },
    { $exception_list: submitted },
    {
      cache,
      projectId: 1,
      timedOut: true,
    },
  ).pipe(
    Effect.map(({ group }) => group),
    Effect.provide(Digest.layerWebCrypto),
  );

describe("an error past the limits of source maps and the record", () => {
  it.effect.each(["frame", "cause"] as const)(
    "keeps the record as it was without the last %s",
    (kind) =>
      Effect.gen(function* () {
        const one = yield* analyzed(past[kind](native("a"), native("b")));
        const two = yield* analyzed(past[kind](native("a"), native("c")));
        const list = past[kind](native("a"), native("b"));
        const within =
          kind === "cause"
            ? list.slice(0, 10)
            : [
                thrown(
                  ...Array.from({ length: 99 }, () => native("map")),
                  native("a"),
                ),
              ];
        expect(one?.record).toHaveLength(kind === "cause" ? 20 : 101);
        expect(one?.record).toEqual((yield* analyzed(within))?.record);
        expect(two?.record).toEqual(one?.record);
        expect(two?.fingerprint === one?.fingerprint).toBe(kind === "cause");
      }),
  );

  it.effect.each(["frame", "cause"] as const)(
    "takes a stack as mapped when only a %s past the limits isn't",
    (kind) =>
      Effect.gen(function* () {
        const cache = new GroupingCache();
        const mapped = (name: string) => {
          const raw = frame(name, `${name}.js`, { chunk_id: name });
          return analyzed(
            past[kind](mappedTo(raw, "cart.ts", "pay"), vendor("v")),
            past[kind](raw, vendor("v")),
            cache,
          );
        };
        const raw = frame("a", "a.js", { chunk_id: "a" });
        const list = past[kind](raw, vendor("v"));
        const unmapped = yield* analyzed(list, list, cache);
        expect((yield* mapped("a"))?.fingerprint).toBe(unmapped?.fingerprint);
        expect((yield* mapped("b"))?.fingerprint).toBe(unmapped?.fingerprint);
      }),
  );

  it.effect(
    "stays apart in the grouping cache by a frame past the limits",
    () =>
      Effect.gen(function* () {
        const cache = new GroupingCache();
        const raw = frame("a", "a.js", { chunk_id: "a" });
        const one = past.frame(raw, native("v"));
        const two = past.frame(raw, native("w"));
        const first = yield* analyzed(one, one, cache);
        const second = yield* analyzed(two, two, cache);
        expect(second?.fingerprint).not.toBe(first?.fingerprint);
      }),
  );

  it.each(["frame", "cause"] as const)(
    "looks up no source map for a %s past the limits",
    (kind) => {
      const raw = frame("a", "a.js", { chunk_id: "a" });
      const properties = { $exception_list: past[kind](raw, vendor("v")) };
      const asked: string[] = [];
      symbolicate(properties, (id) => {
        asked.push(id);
        return "No source map";
      });
      expect(chunkIdsOf(properties)).toEqual(["a"]);
      expect(asked).toEqual(["a"]);
    },
  );
});
