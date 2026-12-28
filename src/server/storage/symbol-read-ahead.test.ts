import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";

import type { UploadedSet } from "../../symbol-sets/symbol-sets.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { symbolSet } from "../testing/test-bundle.ts";
import type { Blobs } from "./blobs.ts";
import { bucketSymbolStore, indexKey } from "./symbol-store.ts";
import { makeSymbolCaches, makeSymbolResolver } from "./symbolicator.ts";

const CALL_MS = 100;
const MIB = 1024 * 1024;
const keyOf = (ref: string) => `p/1/symbol-sets/${ref}`;

const upload = (ref: string, bytes: number) => {
  const set = (padding: number) =>
    symbolSet(
      "function x(){throw 1}",
      JSON.stringify({
        version: 3,
        sources: [`${ref}.ts`],
        names: [`load_${ref}`],
        mappings: "AAAAA",
        padding: "p".repeat(padding),
      }),
      { compression: 0 },
    );
  return set(Math.max(0, bytes - set(0).length));
};

const crash = (refs: readonly string[]): IngestEvent => ({
  token: "phc_shop",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "$exception",
  distinctId: "shopper",
  properties: {
    $exception_list: [
      {
        type: "RangeError",
        stacktrace: {
          type: "raw",
          frames: refs.toReversed().map((ref) => ({
            platform: "web:javascript",
            filename: `https://shop.test/${ref}.js`,
            function: "x",
            lineno: 1,
            colno: 1,
            chunk_id: ref,
          })),
        },
      },
    ],
  },
  timestamp: "2026-12-08T12:00:00.000Z",
  receivedAt: "2026-12-08T12:00:01.000Z",
});

const shop = (
  sizes: Readonly<Record<string, number>>,
  isLengthKnown = true,
) => {
  const bucket = memoryBucket();
  for (const [ref, bytes] of Object.entries(sizes)) {
    bucket.objects.set(keyOf(ref), upload(ref, bytes));
  }
  const sizeAt = (key: string) => bucket.objects.get(key)?.length ?? 0;
  const reading = new Map<string, number>();
  const seen = { calls: 0, together: 0, most: 0, bytes: 0, beside: 0 };
  let calling = 0;
  const slowly = <Value, Failure>(
    call: Effect.Effect<Value, Failure>,
    key = "",
    bytes = 0,
  ) =>
    Effect.suspend(() => {
      calling += 1;
      reading.set(key, bytes);
      seen.calls += 1;
      seen.most = Math.max(seen.most, calling);
      const all = [...reading.values()];
      const total = all.reduce((sum, each) => sum + each, 0);
      if (bytes > MIB) {
        seen.beside = Math.max(seen.beside, all.length - 1);
      } else {
        seen.bytes = Math.max(seen.bytes, total);
      }
      return Effect.delay(call, CALL_MS);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          calling -= 1;
          reading.delete(key);
        }),
      ),
    );
  const stuck = new Set<string>();
  const caches = makeSymbolCaches();
  const blobs: Blobs = {
    ...bucket,
    get: (key) =>
      stuck.has(key) ? Effect.never : slowly(bucket.get(key), key, sizeAt(key)),
    size: (key) =>
      stuck.has(key) ? Effect.never : slowly(bucket.size(key), `size ${key}`),
    put: (key, value) => slowly(bucket.put(key, value), `put ${key}`),
  };
  const refs = Object.keys(sizes);
  const sets = refs.map((ref): UploadedSet => ({
    projectId: 1,
    ref,
    storageKey: keyOf(ref),
    contentHash: ref,
    contentLength: isLengthKnown ? sizeAt(keyOf(ref)) : null,
  }));
  const answerWith = (asked: readonly string[], memory = makeSymbolCaches()) =>
    Effect.gen(function* () {
      let took = 0;
      const work = yield* Effect.forkChild(
        makeSymbolResolver({
          lookup: () => Effect.succeed(sets),
          store: bucketSymbolStore(blobs),
          caches: memory,
          budgetMs: 5000,
        }).resolve([crash(asked)], new Map([["phc_shop", 1]])),
      );
      while (work.pollUnsafe() === undefined) {
        yield* TestClock.withLive(Effect.sleep(1));
        if (work.pollUnsafe() === undefined) {
          yield* TestClock.adjust(CALL_MS);
          took += CALL_MS;
        }
        yield* TestClock.withLive(Effect.sleep(1));
      }
      const text = JSON.stringify(yield* Fiber.join(work));
      return { took, mapped: refs.filter((ref) => text.includes(`${ref}.ts`)) };
    });
  const answer = Effect.suspend(() => answerWith(refs));
  return { answer, answerWith, bucket, caches, refs, seen, stuck };
};

const small = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_item, at) => [`small${at}`, 1000]),
  );

it.effect("reads the maps of an error at the same time, at most six", () =>
  Effect.gen(function* () {
    const { answer, bucket, refs, seen } = shop(small(8));
    expect(yield* answer).toEqual({ took: 6 * CALL_MS, mapped: refs });
    expect(seen).toMatchObject({ calls: 24, most: 6 });
    for (const ref of refs) {
      expect(bucket.objects.has(indexKey(keyOf(ref)))).toBe(true);
    }
    expect(yield* answer).toEqual({ took: 4 * CALL_MS, mapped: refs });
  }),
);

it.effect.each([true, false])(
  "reads at most 1 MiB at once, and a larger map alone (length known: %s)",
  (isLengthKnown) =>
    Effect.gen(function* () {
      const half = 0.4 * MIB;
      const { answer, refs, seen } = shop(
        {
          first: half,
          second: half,
          third: half,
          large: 1.5 * MIB,
          fourth: half,
          tiny: 1000,
        },
        isLengthKnown,
      );
      expect((yield* answer).mapped).toEqual(refs);
      expect(seen.bytes).toBeGreaterThan(0.7 * MIB);
      expect(seen.bytes).toBeLessThanOrEqual(MIB);
      expect(seen.beside).toBe(0);
    }),
);

it.effect("reads the large index of a small map alone", () =>
  Effect.gen(function* () {
    const { answer, bucket, refs, seen } = shop(small(4));
    yield* answer;
    const key = indexKey(keyOf("small1"));
    const index = Option.getOrThrow(yield* bucket.get(key));
    bucket.objects.set(
      key,
      `${new TextDecoder().decode(index)}${" ".repeat(2 * MIB)}`,
    );
    expect((yield* answer).mapped).toEqual(refs);
    expect(seen.beside).toBe(0);
  }),
);

it.effect("uses the other maps when the size of one doesn't come", () =>
  Effect.gen(function* () {
    const { answer, refs, stuck } = shop(small(3));
    yield* answer;
    const last = keyOf("small2");
    stuck.add(indexKey(last));
    expect((yield* answer).mapped).toEqual(refs.slice(0, 2));
  }),
);

it.effect("uses the maps in memory while the others don't come", () =>
  Effect.gen(function* () {
    const { answerWith, caches, seen, stuck } = shop(small(4));
    yield* answerWith(["small2", "small3"], caches);
    stuck.add(indexKey(keyOf("small0"))).add(indexKey(keyOf("small1")));
    seen.calls = 0;
    expect(
      (yield* answerWith(["small0", "small1", "small2", "small3"], caches))
        .mapped,
    ).toEqual(["small2", "small3"]);
    expect(seen.calls).toBe(0);
  }),
);

it.effect("asks for no size when there is one map to read", () =>
  Effect.gen(function* () {
    const { answer, refs, seen } = shop(small(1));
    expect(yield* answer).toEqual({ took: 3 * CALL_MS, mapped: refs });
    seen.calls = 0;
    expect(yield* answer).toEqual({ took: CALL_MS, mapped: refs });
    expect(seen.calls).toBe(1);
  }),
);
