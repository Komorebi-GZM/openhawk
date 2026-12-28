import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { analyzeException } from "./exception-properties.ts";
import { groupException } from "./fingerprint.test-support.ts";
import {
  normalizeMessage,
  normalizeSource,
  rawFrameId,
} from "./fingerprint.ts";

const exception = (
  value: string,
  frames?: readonly Record<string, unknown>[],
  type = "TypeError",
) => ({
  $exception_list: [
    { type, value, ...(frames && { stacktrace: { type: "raw", frames } }) },
  ],
});

const appFrame = (
  fn: string,
  file = "https://app.test/assets/index-a1b2c3d4.js?v=2",
  line = 10,
) => ({
  filename: file,
  function: fn,
  lineno: line,
  colno: 5,
  in_app: true,
});

const frame = (fn: string, position: Record<string, number> = {}) => ({
  filename: "https://app.test/assets/index-a1b2c3d4.js",
  function: fn,
  in_app: true,
  ...position,
});

describe("groupException", () => {
  it.effect("names the issue from the first exception", () =>
    Effect.gen(function* test() {
      expect(yield* groupException(exception("x is undefined"))).toMatchObject({
        name: "TypeError",
        description: "x is undefined",
      });
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("groups by frames, not message or line, when there's a stack", () =>
    Effect.gen(function* test() {
      const one = yield* groupException(
        exception("id 1 failed", [appFrame("load", undefined, 10)]),
      );
      const two = yield* groupException(
        exception("other text", [appFrame("load", undefined, 99)]),
      );
      expect(one.fingerprint).toBe(two.fingerprint);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("survives a new build hash in the file name", () =>
    Effect.gen(function* test() {
      const before = yield* groupException(exception("x", [appFrame("load")]));
      const after = yield* groupException(
        exception("x", [
          appFrame("load", "https://app.test/assets/index-ffee9911.js"),
        ]),
      );
      expect(before.fingerprint).toBe(after.fingerprint);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("splits different functions and different types", () =>
    Effect.gen(function* test() {
      const base = yield* groupException(exception("x", [appFrame("load")]));
      const save = yield* groupException(exception("x", [appFrame("save")]));
      const range = yield* groupException(
        exception("x", [appFrame("load")], "RangeError"),
      );
      expect(save.fingerprint).not.toBe(base.fingerprint);
      expect(range.fingerprint).not.toBe(base.fingerprint);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("counts library frames too, as PostHog does", () =>
    Effect.gen(function* test() {
      const lib = {
        filename: "node_modules/react-dom.js",
        function: "commit",
        in_app: false,
      };
      const withLib = yield* groupException(
        exception("x", [lib, appFrame("load")]),
      );
      const without = yield* groupException(exception("x", [appFrame("load")]));
      expect(withLib.fingerprint).not.toBe(without.fingerprint);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("without a stack, groups by the masked message", () =>
    Effect.gen(function* test() {
      const one = yield* groupException(exception('User 42 "bob" not found'));
      const two = yield* groupException(exception('User 7 "amy" not found'));
      const other = yield* groupException(exception("Network down"));
      expect(one.fingerprint).toBe(two.fingerprint);
      expect(one.fingerprint).not.toBe(other.fingerprint);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("uses a client fingerprint, and reads old flat properties", () =>
    Effect.gen(function* test() {
      const custom = yield* groupException({
        ...exception("a"),
        $exception_fingerprint: "checkout",
      });
      const other = yield* groupException({
        ...exception("b"),
        $exception_fingerprint: "checkout",
      });
      expect(custom.fingerprint).toBe(other.fingerprint);
      expect(
        yield* groupException({
          $exception_type: "Error",
          $exception_message: "boom",
        }),
      ).toMatchObject({ name: "Error", description: "boom" });
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});

describe("normalizers", () => {
  it.each([
    ["Order 123 failed after 1.5s", "Order # failed after #s"],
    ["id 0193f6d2-7c1e-7000-8000-000000000001 gone", "id * gone"],
    ["can't read 'foo'", "can'*'foo'"],
  ])("masks %s", (input, output) => {
    expect(normalizeMessage(input)).toBe(output);
  });

  it.each([
    ["https://x.test/a/b/index-a1b2c3d4.js?v=1", "index-*.js"],
    ["/srv/app/dist/server.js", "server.js"],
    [String.raw`C:\app\main.js`, "main.js"],
  ])("normalizes %s", (input, output) => {
    expect(normalizeSource(input)).toBe(output);
  });
});

describe("stored hashes", () => {
  it.effect("keeps each raw frame id byte for byte", () =>
    Effect.gen(function* test() {
      expect(yield* rawFrameId(frame("load", { lineno: 10, colno: 5 }))).toBe(
        "6d5fc8764935478a2c77b6cbd39f7b76c3b8a504d620831e840c1ff48141812265de9b14b3f51d84d273c05cb303742886aeac4599cea6c0f7c6ece5d7deca22/0",
      );
      expect(yield* rawFrameId(frame("load"))).toBe(
        "8c3510237c361cbf5376c3c287d4e70596d524948dd1e4bdf8ec9fe452ef9765b4d1eb79b481e01496dbe40a5c6f81e7e12265bbec8fac090307b306f2806671/0",
      );
      expect(yield* rawFrameId(frame("läd€n", { lineno: 1, colno: 2 }))).toBe(
        "d25af8d83a3d778643ce12999bb37db4e0470b74531f32e4d10daa9f13e51556f697b0ddecd2987878b9d0785c4e0ba2666cda9f7e14084e62544295c5431975/0",
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("keeps each issue fingerprint byte for byte", () =>
    Effect.gen(function* test() {
      const stack = [
        frame("load", { lineno: 10, colno: 5 }),
        frame("ünïcode", { lineno: 3, colno: 4 }),
      ];
      expect((yield* groupException(exception("x", stack))).fingerprint).toBe(
        "8c8bf2e880125b7704372497c5846c6deb02c53e92d2c0e300e8e59c4759e837",
      );
      expect(
        (yield* groupException(exception("id 42 failed in läd€n"))).fingerprint,
      ).toBe(
        "7496e2bad86e3b415d862865b2018f4226fb1e0a632973583c92f1d3a965192e",
      );
      expect(
        (yield* groupException({ $exception_fingerprint: "mine" })).fingerprint,
      ).toBe("mine");
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});

describe("a fingerprint the app sent", () => {
  it.effect("is kept up to 64 bytes and hashed past them", () =>
    Effect.gen(function* test() {
      const stored = (sent: unknown) =>
        Effect.map(
          groupException({ ...exception("x"), $exception_fingerprint: sent }),
          ({ fingerprint }) => fingerprint,
        );
      const computed = (yield* groupException(exception("x"))).fingerprint;
      for (const kept of ["", " ", " a ", "a".repeat(64), "é".repeat(32)]) {
        expect(yield* stored(kept)).toBe(kept);
      }
      expect(yield* stored("a".repeat(65))).toBe(
        "b83086cd8494e55708ad7ecd82dfb4bca1bda61ecbb7caf0c68967902e709345e5d8305eb7ac0d588afc6cbb75161aa9c8c7e0ea986bd833dafe5e1ccd37345a",
      );
      expect(yield* stored(`${"é".repeat(32)}a`)).toBe(
        "9d936c871f9e8f550a9f56fc9cab3e4c6918ca458f81f8d36094597fea0d71f6afff87c2bd965e85b5090b5f5a783ba6cc19755ae7719544d7cf27adcab0e21c",
      );
      for (const unused of [null, 42, true, ["a"], { key: "a" }]) {
        expect(yield* stored(unused)).toBe(computed);
      }
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});

const fingerprintOf = (list: readonly object[]) =>
  Effect.map(
    analyzeException({ $exception_list: list }),
    ({ group }) => group?.fingerprint,
  ).pipe(Effect.provide(Digest.layerWebCrypto));

const named = (name: string) => ({
  function: name,
  filename: "app.js",
  in_app: true,
});

const causes = (count: number, first = "Error0") =>
  fingerprintOf(
    Array.from({ length: count }, (_value, index) => ({
      type: index === 0 ? first : `Error${index}`,
      value: "v",
    })),
  );

const recursion = (depth: number, crash = "crash") =>
  fingerprintOf([
    {
      type: "RangeError",
      stacktrace: {
        frames: [
          ...Array.from({ length: depth }, () => named("again")),
          named(crash),
        ],
      },
    },
  ]);

describe("errors past the grouping limits", () => {
  it.effect("counts every frame of a recursion", () =>
    Effect.gen(function* () {
      expect(yield* recursion(150)).not.toBe(yield* recursion(3000));
      expect(yield* recursion(150)).not.toBe(yield* recursion(150, "other"));
      expect(yield* recursion(98)).not.toBe(yield* recursion(99));
    }),
  );

  it.effect("groups by the thrown error and its first causes", () =>
    Effect.gen(function* () {
      expect(yield* causes(11)).toBe(yield* causes(51));
      expect(yield* causes(11)).not.toBe(yield* causes(11, "Other"));
      expect(yield* causes(9)).not.toBe(yield* causes(10));
    }),
  );
});
