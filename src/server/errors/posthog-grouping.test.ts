import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { analyzeException } from "./exception-properties.ts";

type Json = Readonly<Record<string, unknown>>;

const thrown = (type: string, frames?: readonly Json[], value = "x") => ({
  type,
  value,
  ...(frames && { stacktrace: { type: "raw", frames } }),
});

const sent = (properties: Json, ...list: readonly Json[]) =>
  Effect.map(
    analyzeException({ ...properties, $exception_list: list }),
    ({ group }) => ({ id: group?.fingerprint, name: group?.name }),
  ).pipe(Effect.provide(Digest.layerWebCrypto));

const by = (lib: string, version: string) => ({
  $lib: lib,
  $lib_version: version,
});

const custom = (name: string, filename: string, extra: Json = {}) => ({
  platform: "custom",
  function: name,
  filename,
  ...extra,
});
const web = (name: string, filename?: string, extra: Json = {}) => ({
  platform: "web:javascript",
  function: name,
  filename,
  lineno: 1,
  colno: 14,
  in_app: true,
  ...extra,
});

const main = custom("main", "main.x");
const pay = custom("pay", "cart.x");

const mapped = (source: string, extra: Json = {}) =>
  web("a", "https://app.test/a.js", {
    chunk_id: "a",
    resolved: true,
    source,
    ...extra,
  });
const helper = (name: string) =>
  web(name, "https://app.test/a.js", { chunk_id: "a", resolved: false });
const dart = (path: string) =>
  custom("pay", "page.dart", { platform: "dart", abs_path: path });
const python = (extra: Json) => {
  const frame = {
    function: "pay",
    filename: "shop/cart.py",
    abs_path: "/srv/shop/cart.py",
    module: "shop.cart",
    lineno: 3,
  };
  const frames = [{ ...frame, ...extra }];
  return sent({}, { ...thrown("E"), stacktrace: { frames } });
};
const exit = (pid: string, wait: number) =>
  thrown(`#PID<${pid}> dropped from queue after ${wait}ms`, [pay]);

const stack = (...frames: readonly Json[]) => sent({}, thrown("E", frames));
const message = (value: string, frames?: readonly Json[]) =>
  sent({}, thrown("E", frames, value));

describe("an SDK that turned its order around (normalization.rs:87-158)", () => {
  it.effect.each([
    ["posthog-android", "3.55.1", "3.56.0"],
    ["posthog-elixir", "2.12.0", "2.13.0"],
    ["posthog-flutter", "5.9.0", "5.33.0"],
    ["posthog-go", "1.19.0", "v1.20"],
    ["posthog-php", "4.10.0", "4.11.0"],
    ["posthog-rs", "", "0.19.0"],
    ["posthog-server", "2.8.9", "2.9.0"],
  ] as const)("keeps an error of %s in one issue", ([lib, before, after]) =>
    Effect.gen(function* () {
      const old = by(lib, before);
      const now = by(lib, after);
      const issue = yield* sent(now, thrown("E", [main, pay]));
      expect(yield* sent(old, thrown("E", [pay, main]))).toEqual(issue);
      expect(yield* sent(now, thrown("E", [pay, main]))).not.toEqual(issue);
    }),
  );

  it.effect("keeps a Python error with a cause in one issue", () =>
    Effect.gen(function* () {
      const outer = thrown("CheckoutError", [pay]);
      const cause = thrown("KeyError", [main]);
      const old = yield* sent(by("posthog-python", "7.30.0"), cause, outer);
      const now = yield* sent(by("posthog-python", "7.31.0"), outer, cause);
      expect(old.id).toBe(now.id);
    }),
  );
});

it.effect("a very long version is read in time", () =>
  Effect.gen(function* () {
    const version = `1-${" ".repeat(200_000)}\nx`;
    const started = performance.now();
    yield* sent(by("posthog-go", version), thrown("E", [main, pay]));
    expect(performance.now() - started).toBeLessThan(1000);
  }),
);

it.effect("an Elixir process and its wait don't count (mod.rs:380-404)", () =>
  Effect.gen(function* () {
    const elixir = by("posthog-elixir", "2.13.0");
    const go = by("posthog-go", "1.20.0");
    const one = yield* sent(elixir, exit("0.1.2", 12));
    const two = yield* sent(elixir, exit("0.7.0", 3));
    expect(two.id).toBe(one.id);
    expect(two.name).toBe("#PID<0.7.0> dropped from queue after 3ms");
    expect((yield* sent(go, exit("0.1.2", 12))).id).not.toBe(
      (yield* sent(go, exit("0.7.0", 3))).id,
    );
  }),
);

describe("the file of a frame", () => {
  it.effect(
    "counts without its folder, also when a map names it (mod.rs:165-166, 218-262)",
    () =>
      Effect.gen(function* () {
        const react = "node_modules/react-dom/client.js";
        expect(
          yield* stack(mapped(`../.pnpm/react-dom@19.1.0/${react}`)),
        ).toEqual(yield* stack(mapped(`../.pnpm/react-dom@19.2.0/${react}`)));
        expect(yield* stack(mapped("src/cart/index.ts"))).toEqual(
          yield* stack(mapped("src/user/index.ts")),
        );
        expect(yield* stack(mapped("src/cart.ts"))).not.toEqual(
          yield* stack(mapped("src/user.ts")),
        );
      }),
  );

  it.effect(
    "doesn't count in a browser without an http address (js.rs:138-176, 294)",
    () =>
      Effect.gen(function* () {
        const none = yield* stack(web("load"));
        const extension = "chrome-extension://abcdef/content.js";
        for (const file of ["app.js", "other.js", extension]) {
          expect(yield* stack(web("load", file))).toEqual(none);
        }
        expect(
          yield* stack(web("load", "https://app.test/app.js")),
        ).not.toEqual(none);
      }),
  );

  it.effect(
    "counts for a frame that the SDK calls resolved (custom.rs:95, 99)",
    () =>
      Effect.gen(function* () {
        const resolved = { resolved: true };
        expect(yield* stack(custom("pay", "cart.ex", resolved))).not.toEqual(
          yield* stack(custom("pay", "user.ex", resolved)),
        );
      }),
  );

  it.effect(
    "counts for Python frames without a platform (normalization.rs:289-341)",
    () =>
      Effect.gen(function* () {
        const tagged = yield* python({ platform: "python" });
        expect(yield* python({})).toEqual(tagged);
        expect(yield* python({ filename: "shop/user.py" })).not.toEqual(tagged);
      }),
  );

  it.effect("is the full path of a Dart frame (dart.rs:45)", () =>
    Effect.gen(function* () {
      expect(yield* stack(dart("package:shop/cart.dart"))).not.toEqual(
        yield* stack(dart("package:shop/user.dart")),
      );
    }),
  );
});

describe("a mapped stack", () => {
  it.effect(
    "counts the short name of a frame the map can't place (js.rs:97-101, 273-287)",
    () =>
      Effect.gen(function* () {
        const load = mapped("cart.ts", { resolved_name: "load" });
        expect(yield* stack(helper("r"), load)).not.toEqual(
          yield* stack(helper("n"), load),
        );
      }),
  );

  it.effect(
    "has one name for all unnamed functions of a file (js.rs:230-231)",
    () =>
      Effect.gen(function* () {
        const unnamed = { resolved_anonymous: true };
        expect(
          yield* stack(mapped("cart.ts", { ...unnamed, function: "a" })),
        ).toEqual(
          yield* stack(
            mapped("cart.ts", { ...unnamed, function: "b", line: 9 }),
          ),
        );
        expect(yield* stack(mapped("cart.ts", { function: "a" }))).not.toEqual(
          yield* stack(mapped("cart.ts", { function: "b" })),
        );
      }),
  );
});

it.effect("the message counts only without a stack (mod.rs:429-441)", () =>
  Effect.gen(function* () {
    expect(yield* message("first", [])).toEqual(yield* message("second", []));
    expect(yield* message("first")).not.toEqual(yield* message("second"));
  }),
);

const deep = (count: number, other?: number) =>
  stack(
    ...Array.from({ length: count }, (_frame, index) =>
      index === other ? pay : main,
    ),
  );

describe("a long error (mod.rs:155, 160)", () => {
  it.effect.each([
    [101, 0],
    [1000, 500],
  ] as const)("of %i frames counts frame %i", ([count, other]) =>
    Effect.gen(function* () {
      expect(yield* deep(count, other)).not.toEqual(yield* deep(count));
    }),
  );
});

describe("a long text counts up to its cut (exception_event.rs:41-54, 679-680)", () => {
  const elixir = by("posthog-elixir", "2.13.0");
  const digits = "1".repeat(9990);
  const fewer = "1".repeat(16);

  it.effect.each([
    ["a".repeat(256), `${"a".repeat(252)}...`],
    [`a${"é".repeat(128)}`, `a${"é".repeat(125)}...`],
    [`${"a".repeat(251)}😀b`, `${"a".repeat(251)}...`],
    [`${"a".repeat(245)}#PID<0.1.2> x`, `${"a".repeat(245)}#PID<0....`],
  ] as const)("type %#", ([long, cut]) =>
    Effect.gen(function* () {
      const whole = yield* sent(elixir, thrown(long, [main]));
      expect(whole.id).toBe((yield* sent(elixir, thrown(cut, [main]))).id);
      expect(whole.name).toBe(long);
    }),
  );

  it.effect.each([
    [`${digits}klmnopqrstu`, `${fewer}klmnopq...`],
    [`${digits}klmnopéqrs`, `${fewer}klmnop...`],
  ] as const)("message %#", ([long, cut]) =>
    Effect.gen(function* () {
      expect(yield* message(long)).toEqual(yield* message(cut));
    }),
  );

  it.effect("but whole when it just fits", () =>
    Effect.gen(function* () {
      const type = "a".repeat(254);
      expect((yield* sent({}, thrown(`${type}b`, [main]))).id).not.toBe(
        (yield* sent({}, thrown(`${type}c`, [main]))).id,
      );
      expect(yield* message(`${digits}klmnopqrst`)).toEqual(
        yield* message(`${fewer}klmnopqrst`),
      );
    }),
  );
});

it.effect(
  "an empty fingerprint of the app counts (exception_event.rs:339, 739)",
  () =>
    Effect.gen(function* () {
      const own = { $exception_fingerprint: "" };
      expect((yield* sent(own, thrown("A", [main]))).id).toBe(
        (yield* sent(own, thrown("B", [pay]))).id,
      );
    }),
);
