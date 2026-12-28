import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Result, Schema } from "effect";
import { TestClock } from "effect/testing";

import type { KeyFacts } from "../../lake-scope/lake-scope.ts";
import { ApiError } from "../api/errors.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import type { CacheLimits, KeyParts } from "./cache.ts";
import { ResultCache, cacheKey, cached, rowBytes } from "./cache.ts";

const LIMITS: CacheLimits = {
  maxBytes: 100,
  entryBytes: 40,
  ttlMs: 60_000,
  breakAfter: 2,
};

const makeCache = (limits: CacheLimits = LIMITS) =>
  new ResultCache<string, ApiError>(
    limits,
    (value) => new TextEncoder().encode(value),
    (data) => new TextDecoder().decode(data),
  );

const counting = (value: string) => {
  const calls = { count: 0 };
  const run = Effect.sync(() => {
    calls.count += 1;
    return value;
  });
  return { calls, run };
};

const failing = (status: number) => {
  const calls = { count: 0 };
  const run = Effect.suspend(() => {
    calls.count += 1;
    return Effect.fail(
      new ApiError({
        status,
        type: "validation_error",
        code: `code_${calls.count}`,
        detail: "refused",
      }),
    );
  });
  return { calls, run };
};

describe("the result cache", () => {
  it.effect("serves a hit until its TTL passes", () =>
    Effect.gen(function* () {
      const cache = makeCache();
      const { calls, run } = counting("rows");
      expect(yield* cached(cache, "k", run)).toBe("rows");
      expect(yield* cached(cache, "k", run)).toBe("rows");
      expect(calls.count).toBe(1);
      yield* TestClock.adjust(LIMITS.ttlMs);
      expect(yield* cached(cache, "k", run)).toBe("rows");
      expect(calls.count).toBe(2);
    }),
  );

  it.effect("evicts the least recently used entry past its byte bound", () =>
    Effect.gen(function* () {
      const cache = makeCache();
      const fill = (key: string) =>
        cached(cache, key, Effect.succeed("x".repeat(30)));
      yield* fill("a");
      yield* fill("b");
      yield* fill("c");
      yield* fill("a");
      yield* fill("d");
      const now = 0;
      expect(cache.hit("a", now)).toBeDefined();
      expect(cache.hit("b", now)).toBeUndefined();
      expect(cache.hit("c", now)).toBeDefined();
      expect(cache.hit("d", now)).toBeDefined();
    }),
  );

  it.effect("serves but does not keep a result over the entry bound", () =>
    Effect.gen(function* () {
      const cache = makeCache();
      const { calls, run } = counting("y".repeat(41));
      yield* cached(cache, "big", run);
      yield* cached(cache, "big", run);
      expect(calls.count).toBe(2);
    }),
  );

  it.effect(
    "runs a query that starts while an identical one is still running, then serves its result",
    () =>
      Effect.gen(function* () {
        const cache = makeCache();
        const started = yield* Deferred.make<void>();
        const calls = { count: 0 };
        const run = Effect.gen(function* () {
          calls.count += 1;
          if (calls.count === 1) {
            yield* Deferred.done(started, Exit.void);
            return yield* Effect.never;
          }
          return `run ${calls.count}`;
        });
        const first = yield* Effect.forkChild(cached(cache, "k", run));
        yield* Deferred.await(started);
        expect(yield* cached(cache, "k", run)).toBe("run 2");
        expect(yield* cached(cache, "k", run)).toBe("run 2");
        expect(calls.count).toBe(2);
        yield* Fiber.interrupt(first);
        expect(yield* cached(cache, "k", run)).toBe("run 2");
        expect(calls.count).toBe(2);
      }),
  );

  it.effect(
    "keeps the first finished result when an identical query finishes after it",
    () =>
      Effect.gen(function* () {
        const cache = makeCache();
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const calls = { count: 0 };
        const run = Effect.gen(function* () {
          calls.count += 1;
          if (calls.count === 1) {
            yield* Deferred.done(started, Exit.void);
            yield* Deferred.await(finish);
            return "earlier, finished later";
          }
          return "later, finished first";
        });
        const first = yield* Effect.forkChild(cached(cache, "k", run));
        yield* Deferred.await(started);
        expect(yield* cached(cache, "k", run)).toBe("later, finished first");
        yield* Deferred.done(finish, Exit.void);
        expect(yield* Fiber.join(first)).toBe("earlier, finished later");
        expect(yield* cached(cache, "k", run)).toBe("later, finished first");
        expect(calls.count).toBe(2);
      }),
  );

  it.effect(
    "answers a query from its own run when an identical one running beside it fails",
    () =>
      Effect.gen(function* () {
        const cache = makeCache();
        const started = yield* Deferred.make<void>();
        const fail = yield* Deferred.make<void>();
        const calls = { count: 0 };
        const run = Effect.gen(function* () {
          calls.count += 1;
          if (calls.count === 1) {
            yield* Deferred.done(started, Exit.void);
            yield* Deferred.await(fail);
            return yield* new ApiError({
              status: 503,
              type: "server_error",
              code: "clickhouse_at_capacity",
              detail: "Basin query failed",
            });
          }
          return "own";
        });
        const first = yield* Effect.forkChild(
          Effect.result(cached(cache, "k", run)),
        );
        yield* Deferred.await(started);
        const second = yield* Effect.forkChild(cached(cache, "k", run));
        yield* Effect.yieldNow;
        yield* Deferred.done(fail, Exit.void);
        expect(Result.isFailure(yield* Fiber.join(first))).toBe(true);
        expect(yield* Fiber.join(second)).toBe("own");
        expect(calls.count).toBe(2);
      }),
  );

  it.effect("caches no failure", () =>
    Effect.gen(function* () {
      const cache = makeCache();
      const { calls, run } = failing(503);
      const first = yield* Effect.result(cached(cache, "k", run));
      const second = yield* Effect.result(cached(cache, "k", run));
      const third = yield* Effect.result(cached(cache, "k", run));
      expect(
        [first, second, third].every((each) => Result.isFailure(each)),
      ).toBe(true);
      expect(calls.count).toBe(3);
    }),
  );

  it.effect(
    "opens a key's circuit after repeated deterministic failures and returns the cached error",
    () =>
      Effect.gen(function* () {
        for (const status of [400, 422]) {
          const cache = makeCache();
          const { calls, run } = failing(status);
          yield* Effect.result(cached(cache, "k", run));
          yield* Effect.result(cached(cache, "k", run));
          const replayed = yield* Effect.result(cached(cache, "k", run));
          expect(calls.count).toBe(2);
          expect(Result.isFailure(replayed) && replayed.failure).toMatchObject({
            status,
            code: "code_2",
          });
          const other = yield* cached(cache, "changed", Effect.succeed("ok"));
          expect(other).toBe("ok");
        }
      }),
  );

  it.effect("never opens the circuit on 429, 503 or 504", () =>
    Effect.gen(function* () {
      for (const status of [429, 503, 504]) {
        const cache = makeCache();
        const { calls, run } = failing(status);
        for (let attempt = 0; attempt < 4; attempt += 1) {
          yield* Effect.result(cached(cache, "k", run));
        }
        expect(calls.count).toBe(4);
      }
    }),
  );

  it.effect("closes the circuit count after a success", () =>
    Effect.gen(function* () {
      const cache = makeCache();
      const { run } = failing(400);
      yield* Effect.result(cached(cache, "k", run));
      yield* cached(cache, "k", Effect.succeed("ok"));
      expect(cache.openCircuit("k")).toBeUndefined();
    }),
  );
});

const FACTS: KeyFacts = {
  incarnation: "uuid",
  days: 365,
  expired: null,
  retentionDeleted: null,
  floorDay: "2026-01-01",
  head: "4",
  erasureEpoch: "1",
  published: "4",
  buildId: "b1",
  fences: "0:",
  hiddenCopies: "0:",
};

const PARTS: KeyParts = {
  projectId: 1,
  tier: "user",
  query: "SELECT 1",
  parameters: { today: "2026-12-15" },
  events: 10,
  facts: FACTS,
};

describe("the cache key", () => {
  it.effect(
    "changes with every part: erasure, policy, identity, floor, tier, project and data",
    () =>
      Effect.gen(function* () {
        const base = yield* cacheKey(PARTS);
        expect(yield* cacheKey({ ...PARTS })).toBe(base);
        const variants: KeyParts[] = [
          { ...PARTS, projectId: 2 },
          { ...PARTS, tier: "model" },
          { ...PARTS, query: "SELECT 2" },
          { ...PARTS, parameters: { today: "2026-12-16" } },
          { ...PARTS, events: 11 },
          { ...PARTS, facts: { ...FACTS, erasureEpoch: "2" } },
          { ...PARTS, facts: { ...FACTS, hiddenCopies: "1:1234" } },
          { ...PARTS, facts: { ...FACTS, fences: "1:2026-12-15" } },
          { ...PARTS, facts: { ...FACTS, floorDay: "2026-01-02" } },
          { ...PARTS, facts: { ...FACTS, days: 30 } },
          { ...PARTS, facts: { ...FACTS, expired: "2026-06-01" } },
          { ...PARTS, facts: { ...FACTS, incarnation: "other" } },
          { ...PARTS, facts: { ...FACTS, head: "5" } },
          { ...PARTS, facts: { ...FACTS, published: "5" } },
          { ...PARTS, facts: { ...FACTS, buildId: "b2" } },
          { ...PARTS, facts: { ...FACTS, retentionDeleted: "now" } },
        ];
        const keys = new Set([base]);
        for (const variant of variants) {
          keys.add(yield* cacheKey(variant));
        }
        expect(keys.size).toBe(variants.length + 1);
      }).pipe(Effect.provide(WebCryptoLayer)),
  );
});

describe("sizing before encoding", () => {
  type Rows = { readonly results: readonly (readonly unknown[])[] };
  const rowsCache = (encoded: { count: number }) =>
    new ResultCache<Rows, ApiError>(
      LIMITS,
      (value) => {
        encoded.count += 1;
        return new TextEncoder().encode(JSON.stringify(value));
      },
      (data) =>
        Schema.decodeUnknownSync(
          Schema.Struct({
            results: Schema.Array(Schema.Array(Schema.Unknown)),
          }),
        )(JSON.parse(new TextDecoder().decode(data))),
      rowBytes,
    );

  it("skips a result whose rows pass the entry bound without encoding it", () => {
    const encoded = { count: 0 };
    const cache = rowsCache(encoded);
    cache.remember(
      "1:big",
      { results: [["a".repeat(20)], ["b".repeat(20)]] },
      0,
    );
    expect(encoded.count).toBe(0);
    expect(cache.hit("1:big", 0)).toBeUndefined();
  });

  it("keeps a small result", () => {
    const encoded = { count: 0 };
    const cache = rowsCache(encoded);
    cache.remember("1:small", { results: [["a"]] }, 0);
    expect(encoded.count).toBe(1);
    expect(cache.hit("1:small", 0)).toEqual({ results: [["a"]] });
  });

  it("stops counting rows past the limit", () => {
    const seen = { count: 0 };
    const row = {
      toJSON: () => {
        seen.count += 1;
        return "x".repeat(10);
      },
    };
    const results = Array.from({ length: 100 }, () => [row]);
    expect(rowBytes({ results }, 30)).toBeGreaterThan(30);
    expect(seen.count).toBe(3);
    expect(rowBytes({ results: [["é"], [1]] }, 100)).toBe(
      JSON.stringify(["é"]).length + JSON.stringify([1]).length,
    );
  });
});

it("evicts a project's oldest entry before touching another project's share", () => {
  const cache = makeCache({ ...LIMITS, projectBytes: 40 });
  cache.remember("1:a", "a".repeat(30), 0);
  cache.remember("2:a", "b".repeat(30), 0);
  cache.remember("2:b", "é".repeat(15), 0);
  expect(cache.hit("1:a", 0)).toBeDefined();
  expect(cache.hit("2:a", 0)).toBeUndefined();
  expect(cache.hit("2:b", 0)).toBe("é".repeat(15));
});
