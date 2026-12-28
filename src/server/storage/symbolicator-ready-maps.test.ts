import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import type { UploadedSet, Wanted } from "../../symbol-sets/symbol-sets.ts";
import { topInAppFrame } from "../api/issue-event-fields.ts";
import {
  analyzeException,
  issueTitle,
} from "../errors/exception-properties.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import type { Blobs } from "./blobs.ts";
import { bucketSymbolStore } from "./symbol-store.ts";
import {
  bindIndexText,
  makeSymbolCaches,
  makeSymbolResolver,
} from "./symbolicator.ts";

const MISSING = "missing";
const LARGE_NAME = "x".repeat(8 * 1024 * 1024);

const uploaded = (wanted: readonly Wanted[]): UploadedSet[] =>
  wanted
    .filter(({ ref }) => ref !== MISSING)
    .map(({ project_id: projectId, ref }) => ({
      projectId,
      ref,
      storageKey: `p/1/symbol-sets/${ref}`,
      contentHash: ref,
      contentLength: null,
    }));

const prepared = (ref: string) =>
  new TextEncoder().encode(
    bindIndexText(
      ref,
      JSON.stringify({
        version: 2,
        sources: [`${ref}.ts`],
        names: [],
        mappings: "AAAA",
        ignoreList: [],
        scoped: true,
        dart2js: false,
        scopes: [0, 0, 0, 5, 0],
        scopeNames: [
          `load_${ref}`,
          ...(ref.startsWith("large") ? [LARGE_NAME] : []),
        ],
      }),
    ),
  );

const thrown = (type: string, refs: readonly string[]) => ({
  type,
  value: "negative price",
  stacktrace: {
    type: "raw",
    frames: refs.map((ref) => ({
      platform: "web:javascript",
      filename: `https://shop.test/${ref}.js`,
      function: "x",
      lineno: 1,
      colno: 1,
      in_app: true,
      chunk_id: ref,
    })),
  },
});

const error = (...exceptions: readonly object[]) => ({
  token: "phc_shop",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "$exception",
  distinctId: "shopper",
  properties: { $exception_list: exceptions },
  timestamp: "2026-12-08T12:00:00.000Z",
  receivedAt: "2026-12-08T12:00:01.000Z",
});

interface Setup {
  readonly slow?: readonly string[];
  readonly caches?: ReturnType<typeof makeSymbolCaches>;
}

const capture = (
  batch: readonly ReturnType<typeof error>[],
  { slow = [], caches = makeSymbolCaches() }: Setup = {},
) =>
  Effect.gen(function* () {
    const read: string[] = [];
    const get: Blobs["get"] = (key) => {
      const ref = /symbol-sets\/(?<ref>\w+)/u.exec(key)?.groups?.["ref"] ?? "";
      read.push(ref);
      const found = Effect.succeedSome(prepared(ref));
      return slow.includes(ref) ? Effect.delay(found, 60_000) : found;
    };
    let timedOut = false;
    const work = yield* Effect.forkChild(
      makeSymbolResolver({
        lookup: (wanted) => Effect.succeed(uploaded(wanted)),
        store: bucketSymbolStore({
          ...memoryBucket(),
          get,
          size: () => Effect.succeedSome(1000),
        }),
        caches,
      }).resolve(batch, new Map([["phc_shop", 1]]), () => {
        timedOut = true;
      }),
    );
    yield* TestClock.withLive(Effect.sleep(5));
    yield* TestClock.adjust(slow.length > 0 ? 5000 : 0);
    const events = yield* Fiber.join(work);
    const analyzed = yield* Effect.forEach(events, ({ properties }, index) =>
      analyzeException(properties, batch[index]?.properties, {
        cache: caches.grouping,
        projectId: 1,
        timedOut,
      }),
    ).pipe(Effect.provide(WebCryptoLayer));
    return {
      read,
      timedOut,
      errors: analyzed.map(({ group, properties }) => ({
        fingerprint: group?.fingerprint,
        properties,
        text: JSON.stringify(properties),
      })),
    };
  });

const LATE = "Symbolication took longer than the 5000 ms ingest budget";

it.effect("uses the maps that are ready when time runs out", () =>
  Effect.gen(function* () {
    const batch = ["ready", "slow", "later"].map((ref) =>
      error(thrown("RangeError", [ref])),
    );
    const caches = makeSymbolCaches();
    const { errors, timedOut } = yield* capture(batch, {
      slow: ["slow"],
      caches,
    });
    expect(timedOut).toBe(true);
    expect(errors[0]?.text).toContain("load_ready");
    expect(errors[0]?.text).not.toContain(LATE);
    expect(errors[1]?.text).toContain(LATE);
    expect(errors[2]?.text).toContain(LATE);
    yield* TestClock.adjust(60_000);
    const again = yield* capture(batch, { caches });
    expect(again.read).toEqual([]);
    expect(again.errors[2]?.text).toContain("load_later");
  }),
);

it.effect(
  "keeps the fingerprint of the last minute once all maps are read",
  () =>
    Effect.gen(function* () {
      const batch = [error(thrown("RangeError", ["a", "b", "c"]))];
      const caches = makeSymbolCaches();
      const first = yield* capture(batch, { slow: ["b"], caches });
      yield* TestClock.adjust(50_000);
      const second = yield* capture(batch, { caches });
      expect(first.timedOut).toBe(true);
      expect(second.timedOut).toBe(false);
      expect(second.errors[0]?.text).toContain("load_c");
      expect(second.errors[0]?.fingerprint).toBe(first.errors[0]?.fingerprint);
    }),
);

const chain = error(
  thrown("CheckoutError", ["outer", "caller"]),
  thrown("RangeError", ["entry", "crash"]),
);

it.effect("reads the maps from the deepest cause's crash outwards", () =>
  Effect.gen(function* () {
    const { read } = yield* capture([chain]);
    expect(read).toEqual(["crash", "entry", "caller", "outer"]);
    const refs = Array.from({ length: 10 }, (_item, at) => `c${at}`);
    const { errors } = yield* capture([error(thrown("RangeError", refs))]);
    const text = errors[0]?.text ?? "";
    expect(refs.filter((ref) => text.includes(`load_${ref}`))).toEqual(
      refs.slice(2),
    );
  }),
);

it.effect("shows the frame that failed when only the first map is ready", () =>
  Effect.gen(function* () {
    const { errors } = yield* capture([chain], { slow: ["entry"] });
    const properties = errors[0]?.properties ?? {};
    expect(issueTitle(properties)).toEqual({
      name: "CheckoutError",
      description: "negative price",
    });
    expect(
      topInAppFrame(properties, { function: "none", source: "none" }),
    ).toMatchObject({ source: "crash.ts" });
    expect(properties["$exception_functions"]).toEqual(["x", "load_crash"]);
    expect(errors[0]?.text).toContain(LATE);
  }),
);

it.effect("groups an error that ran out of time by its frames as sent", () =>
  Effect.gen(function* () {
    const crashFirst = ["crash", "entry", "caller", "outer"];
    const outOfTime = yield* Effect.forEach(crashFirst, (slow, ready) =>
      Effect.gen(function* () {
        const { errors } = yield* capture([chain], { slow: [slow] });
        expect(errors[0]?.text.split('"resolved":true')).toHaveLength(
          ready + 1,
        );
        return errors[0];
      }),
    );
    const whole = (yield* capture([chain])).errors[0];
    const unmapped = yield* analyzeException(chain.properties).pipe(
      Effect.provide(WebCryptoLayer),
    );
    const { fingerprint, record } = unmapped.group ?? {};
    expect(fingerprint).toBeDefined();
    for (const late of outOfTime) {
      expect(late?.fingerprint).toBe(fingerprint);
      expect(late?.properties["$exception_fingerprint_record"]).toEqual(record);
    }
    expect(whole?.fingerprint).not.toBe(fingerprint);
    expect(whole?.text).not.toContain(LATE);
  }),
);

it.effect("groups an error without an upload the same in a large batch", () =>
  Effect.gen(function* () {
    const unfinished = error(thrown("RangeError", [MISSING, "a"]));
    const large = error(
      thrown(
        "TypeError",
        Array.from({ length: 100 }, () => "a"),
      ),
    );
    const alone = yield* capture([unfinished]);
    const { errors, timedOut } = yield* capture([
      unfinished,
      ...Array.from({ length: 40 }, () => large),
    ]);
    const unmapped = yield* analyzeException(large.properties).pipe(
      Effect.provide(WebCryptoLayer),
    );
    expect(alone.timedOut).toBe(false);
    expect(timedOut).toBe(true);
    expect(errors[0]?.fingerprint).toBe(alone.errors[0]?.fingerprint);
    expect(errors[1]?.fingerprint).not.toBe(unmapped.group?.fingerprint);
    expect(errors[40]?.text).toContain("at most 4000 frames");
  }),
);

const lateBehind = (...refs: readonly string[]) =>
  Effect.gen(function* () {
    const caches = makeSymbolCaches();
    yield* capture([error(thrown("RangeError", ["known"]))], { caches });
    const batch = [error(thrown("RangeError", ["known", "slow", ...refs]))];
    const { errors } = yield* capture(batch, { slow: ["slow"], caches });
    const unmapped = yield* analyzeException(batch[0]?.properties ?? {}).pipe(
      Effect.provide(WebCryptoLayer),
    );
    expect(errors[0]?.fingerprint).toBe(unmapped.group?.fingerprint);
    return errors[0]?.text ?? "";
  });

it.effect("uses a map in memory when time runs out, but doesn't hold it", () =>
  Effect.gen(function* () {
    const small = yield* lateBehind("small");
    expect(small).toContain("load_small");
    expect(small).toContain("load_known");
    const large = yield* lateBehind("large1", "large2");
    expect(large).toContain("load_large1");
    expect(large).toContain(LATE);
    expect(large).not.toContain("load_known");
  }),
);
