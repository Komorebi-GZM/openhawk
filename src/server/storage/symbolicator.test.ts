import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect";

import type { UploadedSet } from "../../symbol-sets/symbol-sets.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import {
  memoryBucket,
  oneWriterPerKey,
  refusingWrites,
} from "../testing/memory-bucket.ts";
import type { StackFrame, TestBundle } from "../testing/test-bundle.ts";
import {
  CHECKOUT_SOURCE,
  buildTestBundle,
  symbolSet,
  throwFromCheckout,
} from "../testing/test-bundle.ts";
import type { Blobs } from "./blobs.ts";
import { bucketSymbolStore, indexKey, symbolSetKey } from "./symbol-store.ts";
import { failuresOf, unresolved } from "./symbolicator-frames.test-support.ts";
import {
  bindIndexText,
  makeSymbolCaches,
  makeSymbolResolver,
} from "./symbolicator.ts";

const CHUNK = "chunk-checkout";
const KEY = symbolSetKey(1, "0193f6d2-7c1e-7000-8000-00000000aaaa");
const SET: UploadedSet = {
  projectId: 1,
  ref: CHUNK,
  storageKey: KEY,
  contentHash: "hash",
  contentLength: null,
};

const bucket = memoryBucket();

class Checkout extends Context.Service<
  Checkout,
  { readonly bundle: TestBundle; readonly thrown: readonly StackFrame[] }
>()("openhawk/storage/symbolicator.test/Checkout") {}

const checkout = Layer.effect(
  Checkout,
  Effect.gen(function* makeCheckout() {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "openhawk-symbolicator-" }),
    );
    const bundle = yield* buildTestBundle(root, CHECKOUT_SOURCE);
    return { bundle, thrown: yield* throwFromCheckout(bundle.script) };
  }),
).pipe(Layer.provide(NodeServices.layer));

const reset = Effect.gen(function* reset() {
  const { bundle } = yield* Checkout;
  bucket.objects.clear();
  bucket.objects.set(KEY, symbolSet(bundle.script, bundle.map));
});

const exception = (thrown: readonly StackFrame[]): IngestEvent => ({
  token: "phc_shop",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "$exception",
  distinctId: "shopper",
  properties: {
    $exception_list: [
      {
        type: "RangeError",
        value: "negative price -1",
        stacktrace: {
          type: "raw",
          frames: thrown.toReversed().map((frame) => ({
            platform: "web:javascript",
            filename: "https://shop.test/assets/checkout.js",
            function: frame.function,
            lineno: frame.lineno,
            colno: frame.colno,
            in_app: true,
            chunk_id: CHUNK,
          })),
        },
      },
    ],
  },
  timestamp: "2026-12-08T12:00:00.000Z",
  receivedAt: "2026-12-08T12:00:01.000Z",
});

const Exceptions = Schema.Array(
  Schema.Struct({
    stacktrace: Schema.Struct({ frames: Schema.Array(Schema.Unknown) }),
  }),
);

const resolvedFrames = (writes: Blobs = bucket) =>
  Effect.flatMap(Checkout, ({ thrown }) =>
    makeSymbolResolver({
      lookup: () => Effect.succeed([SET]),
      store: bucketSymbolStore(writes),
      caches: makeSymbolCaches(),
      budgetMs: 60_000,
    }).resolve([exception(thrown)], new Map([["phc_shop", 1]])),
  ).pipe(
    Effect.map(([event]) => {
      const items = Schema.decodeUnknownSync(Exceptions)(
        event?.properties["$exception_list"],
      );
      return items[0]?.stacktrace.frames ?? [];
    }),
  );

const storedIndex = bucket
  .get(indexKey(KEY))
  .pipe(
    Effect.map((body) =>
      Option.getOrUndefined(
        Option.map(body, (bytes) => new TextDecoder().decode(bytes)),
      ),
    ),
  );

const expectPriceWithTax = (frames: readonly unknown[]) =>
  Effect.map(Checkout, ({ thrown }) => {
    expect(frames).toHaveLength(thrown.length);
    expect(unresolved(frames)).toEqual([]);
    expect(failuresOf(frames)).toEqual([]);
    expect(frames).toContainEqual(
      expect.objectContaining({
        resolved: true,
        resolved_name: "priceWithTax",
      }),
    );
  });

layer(checkout, { excludeTestServices: true })("symbolicator", (it) => {
  it.effect("rebuilds a stored index it can't read", () =>
    Effect.gen(function* test() {
      yield* reset;
      bucket.objects.set(indexKey(KEY), bindIndexText("hash", "unreadable"));
      yield* expectPriceWithTax(yield* resolvedFrames());
      expect(yield* storedIndex).not.toContain("unreadable");
    }),
  );

  it.effect("resolves frames of a map with sections", () =>
    Effect.gen(function* test() {
      const { bundle } = yield* Checkout;
      const map: unknown = JSON.parse(bundle.map);
      const sections = [{ offset: { line: 0, column: 0 }, map }];
      bucket.objects.clear();
      bucket.objects.set(
        KEY,
        symbolSet(bundle.script, JSON.stringify({ version: 3, sections })),
      );
      yield* expectPriceWithTax(yield* resolvedFrames());
      expect(yield* storedIndex).toContain("priceWithTax");
    }),
  );

  it.effect("resolves frames when the index can't be saved", () =>
    Effect.gen(function* test() {
      yield* reset;
      yield* expectPriceWithTax(yield* resolvedFrames(refusingWrites(bucket)));
      expect(bucket.objects.has(indexKey(KEY))).toBe(false);
    }),
  );

  it.effect("removes a symbol set's index with it, if it has one", () =>
    Effect.gen(function* test() {
      yield* reset;
      yield* resolvedFrames();
      expect(bucket.objects.size).toBe(2);
      const store = bucketSymbolStore(bucket);
      yield* store.remove([KEY]);
      expect(bucket.objects.size).toBe(0);
      yield* reset;
      yield* store.remove([KEY]);
      expect(bucket.objects.size).toBe(0);
    }),
  );

  it.effect("resolves two batches that build one index at once", () =>
    Effect.gen(function* test() {
      yield* reset;
      const writes = oneWriterPerKey(bucket);
      const batches = yield* Effect.all(
        [resolvedFrames(writes), resolvedFrames(writes)],
        { concurrency: "unbounded" },
      );
      for (const frames of batches) {
        yield* expectPriceWithTax(frames);
      }
      expect(yield* storedIndex).toContain("priceWithTax");
    }),
  );

  it.effect("builds one index for requests that arrive together", () =>
    Effect.gen(function* test() {
      yield* reset;
      const { thrown } = yield* Checkout;
      const store = bucketSymbolStore(bucket);
      let saved = 0;
      const resolver = makeSymbolResolver({
        lookup: () => Effect.succeed([SET]),
        store: {
          ...store,
          bytes: (key) => Effect.delay(store.bytes(key), 20),
          put: (key, value) =>
            Effect.suspend(() => {
              saved += 1;
              return Effect.delay(store.put(key, value), 20);
            }),
        },
        caches: makeSymbolCaches(),
        budgetMs: 60_000,
      });
      const requests = yield* Effect.all(
        Array.from({ length: 8 }, () =>
          resolver.resolve([exception(thrown)], new Map([["phc_shop", 1]])),
        ),
        { concurrency: "unbounded" },
      );
      for (const [event] of requests) {
        expect(JSON.stringify(event)).toContain("priceWithTax");
      }
      expect(saved).toBe(1);
      expect(yield* storedIndex).toContain("priceWithTax");
    }),
  );

  it.effect("stops mapping a batch at 4,000 frames and says so", () =>
    Effect.gen(function* () {
      let overBudget = 0;
      const frames = Array.from({ length: 100 }, () => ({
        function: "f",
        filename: "https://shop.test/assets/checkout.js",
        lineno: 1,
        colno: 1,
        in_app: true,
      }));
      const events = yield* makeSymbolResolver({
        lookup: () => Effect.succeed([]),
        store: bucketSymbolStore(bucket),
        caches: makeSymbolCaches(),
        budgetMs: 60_000,
      }).resolve(
        Array.from({ length: 41 }, () => exception(frames)),
        new Map([["phc_shop", 1]]),
        () => {
          overBudget += 1;
        },
      );
      const texts = events.map((item) => JSON.stringify(item.properties));
      expect(overBudget).toBe(100);
      expect(texts[39]).not.toContain("at most 4000 frames");
      expect(texts[40]).toContain("at most 4000 frames");
    }),
  );
});
