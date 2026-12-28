import { NodeServices } from "@effect/platform-node";
import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { SymbolSets } from "../../symbol-sets/symbol-sets.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  CheckoutBundle,
  checkoutBundleLayer,
  symbolSet,
} from "../testing/test-bundle.ts";
import { BlobUnavailable } from "./blobs.ts";
import { makeSymbolCaches, SymbolIndexCache } from "./symbol-caches.ts";
import { invalidMapMessage } from "./symbol-index-marker.ts";
import type { SymbolStore } from "./symbol-store.ts";
import { bucketSymbolStore, indexKey, symbolSetKey } from "./symbol-store.ts";
import { failuresOf, unresolved } from "./symbolicator-frames.test-support.ts";
import { makeSymbolResolver } from "./symbolicator.ts";

const bucket = memoryBucket();

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const SET_ID = "0193f6d2-7c1e-7000-8000-00000000aaaa";
const CHUNK = "chunk-checkout";
const KEY = symbolSetKey(1, SET_ID);
const HOUR = 60 * 60 * 1000;

let counter = 0;

const checkout = checkoutBundleLayer("openhawk-symbolicator-").pipe(
  Layer.provide(NodeServices.layer),
);

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, error_issues, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_shop', 'shop')",
    );
    yield* query(
      `insert into error_tracking_symbol_sets
        (id, project_id, ref, storage_key, content_hash, content_length)
        values ('${SET_ID}', 1, '${CHUNK}', '${KEY}', 'hash', null)`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

const exception = (chunkOf: (index: number) => string = () => CHUNK) =>
  Effect.map(CheckoutBundle, ({ frames: thrown }): IngestEvent => {
    counter += 1;
    return {
      token: "phc_shop",
      uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
      event: "$exception",
      distinctId: "shopper",
      properties: {
        $exception_list: [
          {
            type: "RangeError",
            value: "negative price -1",
            stacktrace: {
              type: "raw",
              frames: thrown.toReversed().map((frame, index) => ({
                platform: "web:javascript",
                filename: "https://shop.test/assets/checkout.js",
                function: frame.function,
                lineno: frame.lineno,
                colno: frame.colno,
                in_app: true,
                chunk_id: chunkOf(index),
              })),
            },
          },
        ],
      },
      timestamp: "2026-12-08T12:00:00.000Z",
      receivedAt: "2026-12-08T12:00:01.000Z",
    };
  });

const resolvedFrames = (
  event: IngestEvent,
  indexes = new SymbolIndexCache(),
  store: SymbolStore["Service"] = bucketSymbolStore(bucket),
) =>
  Effect.gen(function* framesOf() {
    const [resolved] = yield* makeSymbolResolver({
      lookup: (yield* SymbolSets).uploaded,
      store,
      caches: { ...makeSymbolCaches(), indexes },
    }).resolve([event], new Map([[event.token, 1]]));
    const exceptions = resolved?.properties["$exception_list"];
    const items = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          stacktrace: Schema.Struct({ frames: Schema.Array(Schema.Unknown) }),
        }),
      ),
    )(exceptions);
    return items[0]?.stacktrace.frames ?? [];
  });

const putObject = (key: string, value: string | Uint8Array) =>
  bucket.put(key, value);

const putSymbolSet = (key: string) =>
  Effect.flatMap(CheckoutBundle, ({ bundle }) =>
    putObject(key, symbolSet(bundle.script, bundle.map)),
  );

const thrownCount = Effect.map(CheckoutBundle, ({ frames }) => frames.length);

const addSymbolSet = (index: number, ref: string) =>
  Effect.gen(function* add() {
    const id = `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`;
    const key = symbolSetKey(1, id);
    yield* query(
      `insert into error_tracking_symbol_sets
        (id, project_id, ref, storage_key, content_hash, content_length)
        values ('${id}', 1, '${ref}', '${key}', 'hash', null)`,
    );
    yield* putSymbolSet(key);
  });

const failingStore = (
  bytes: SymbolStore["Service"]["bytes"],
): SymbolStore["Service"] => ({ ...bucketSymbolStore(bucket), bytes });

const lastUsed = Effect.map(
  query<{ readonly ms: number | null }>(
    `select (extract(epoch from last_used) * 1000)::float8 as ms
      from error_tracking_symbol_sets where id = '${SET_ID}'`,
  ),
  (rows) => rows[0]?.ms ?? null,
);

const T0 = Date.parse("2027-01-10T08:00:00.000Z");

layer(Layer.mergeAll(adminLayer, checkout), { excludeTestServices: true })(
  "resolving exception frames with the standalone symbolicator",
  (it) => {
    it.effect(
      "resolves frames from the uploaded symbol set and keeps the index for later batches",
      () =>
        Effect.gen(function* test() {
          yield* putSymbolSet(KEY);
          expect(yield* resolvedFrames(yield* exception())).toContainEqual(
            expect.objectContaining({
              resolved: true,
              source: "../src/checkout.ts",
              line: 15,
              resolved_name: "priceWithTax",
            }),
          );
          expect(bucket.objects.has(indexKey(KEY))).toBe(true);

          bucket.objects.delete(KEY);
          expect(yield* resolvedFrames(yield* exception())).toContainEqual(
            expect.objectContaining({
              resolved: true,
              resolved_name: "totalOf",
            }),
          );
        }),
    );

    it.effect(
      "never writes last_used while resolving; capture makes no Postgres writes and the fold records use",
      () =>
        Effect.gen(function* test() {
          const indexes = new SymbolIndexCache();
          yield* putSymbolSet(KEY);
          yield* TestClock.setTime(T0);
          expect(
            yield* resolvedFrames(yield* exception(), indexes),
          ).toContainEqual(
            expect.objectContaining({ resolved_name: "priceWithTax" }),
          );
          expect(yield* lastUsed).toBe(null);

          yield* TestClock.setTime(T0 + 25 * HOUR);
          yield* resolvedFrames(yield* exception(), indexes);
          expect(yield* lastUsed).toBe(null);
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("reuses an index it already loaded in this Worker", () =>
      Effect.gen(function* test() {
        const indexes = new SymbolIndexCache();
        yield* putSymbolSet(KEY);
        yield* resolvedFrames(yield* exception(), indexes);
        bucket.objects.clear();
        expect(
          yield* resolvedFrames(yield* exception(), indexes),
        ).toContainEqual(
          expect.objectContaining({ resolved_name: "priceWithTax" }),
        );
      }),
    );

    it.effect(
      "resolves every frame of a batch that needs two new indexes, as it stores it",
      () =>
        Effect.gen(function* test() {
          yield* putSymbolSet(KEY);
          yield* addSymbolSet(2, "chunk-cart");
          const frames = yield* resolvedFrames(
            yield* exception((index) =>
              index % 2 === 0 ? CHUNK : "chunk-cart",
            ),
          );
          expect(frames).toHaveLength(yield* thrownCount);
          expect(unresolved(frames)).toEqual([]);
          for (const chunk of [CHUNK, "chunk-cart"]) {
            expect(frames).toContainEqual(
              expect.objectContaining({ chunk_id: chunk, resolved: true }),
            );
          }
          expect(failuresOf(frames)).toEqual([]);
        }),
    );

    it.effect(
      "resolves the eight symbol sets a batch may use, and marks the frames past them",
      () =>
        Effect.gen(function* test() {
          const { frames: thrown } = yield* CheckoutBundle;
          const refs = Array.from({ length: 9 }, (_item, index) => `c${index}`);
          for (const [index, ref] of refs.entries()) {
            yield* addSymbolSet(index + 10, ref);
          }
          const event = yield* exception();
          const [first] = thrown.toReversed();
          const list = event.properties["$exception_list"];
          const frames = yield* resolvedFrames({
            ...event,
            properties: {
              $exception_list: [
                {
                  ...(Array.isArray(list) ? list[0] : {}),
                  stacktrace: {
                    type: "raw",
                    frames: refs.map((ref) => ({
                      platform: "web:javascript",
                      filename: "https://shop.test/assets/checkout.js",
                      lineno: first?.lineno,
                      colno: first?.colno,
                      chunk_id: ref,
                    })),
                  },
                },
              ],
            },
          });
          expect(unresolved(frames)).toEqual([]);
          expect(
            frames.filter(
              (frame) =>
                typeof frame === "object" &&
                frame !== null &&
                "resolved" in frame &&
                frame.resolved === true,
            ),
          ).toHaveLength(8);
          expect(failuresOf(frames)).toEqual([
            "A batch resolves at most 8 symbol sets",
          ]);
        }),
    );

    it.effect("marks frames whose chunk has no uploaded symbol set", () =>
      Effect.gen(function* test() {
        const frames = yield* resolvedFrames(
          yield* exception(() => "chunk-unknown"),
        );
        expect(unresolved(frames)).toEqual([]);
        const failures = failuresOf(frames);
        expect(failures).toHaveLength(yield* thrownCount);
        expect(failures[0]).toContain("No source map uploaded");
      }),
    );

    it.effect("marks frames whose uploaded symbol set is missing", () =>
      Effect.gen(function* test() {
        const failures = failuresOf(yield* resolvedFrames(yield* exception()));
        expect(failures).toHaveLength(yield* thrownCount);
        expect(failures[0]).toContain("symbol set is missing");
      }),
    );

    it.effect("marks frames whose symbol set can't be read", () =>
      Effect.gen(function* test() {
        yield* putSymbolSet(KEY);
        const store = bucketSymbolStore({
          ...bucket,
          get: () =>
            Effect.fail(
              new BlobUnavailable({ cause: new Error("R2 is down") }),
            ),
        });
        const failures = failuresOf(
          yield* resolvedFrames(
            yield* exception(),
            new SymbolIndexCache(),
            store,
          ),
        );
        expect(failures).toHaveLength(yield* thrownCount);
        expect(failures[0]).toContain("couldn't be read");
      }),
    );

    it.effect("marks every frame when symbolication itself fails", () =>
      Effect.gen(function* test() {
        yield* putSymbolSet(KEY);
        const failures = failuresOf(
          yield* resolvedFrames(
            yield* exception(),
            new SymbolIndexCache(),
            failingStore(() => Effect.die(new Error("broken store"))),
          ),
        );
        expect(failures).toHaveLength(yield* thrownCount);
        expect(failures[0]).toBe("Symbolication failed");
      }),
    );

    it.effect("doesn't read a symbol set too large to index", () =>
      Effect.gen(function* test() {
        yield* putObject(KEY, new Uint8Array(25 * 1024 * 1024));
        const failures = failuresOf(yield* resolvedFrames(yield* exception()));
        expect(failures[0]).toContain("larger than");
      }),
    );

    it.effect("records why a broken symbol set can't be used, once", () =>
      Effect.gen(function* test() {
        yield* putObject(KEY, "not a symbol set");
        const failures = failuresOf(yield* resolvedFrames(yield* exception()));
        expect(failures).toHaveLength(yield* thrownCount);
        expect(failures[0]).toContain("Invalid source map");
        const stored = Option.map(yield* bucket.get(indexKey(KEY)), (bytes) =>
          new TextDecoder().decode(bytes),
        );
        expect(Option.getOrUndefined(stored)).toContain("Invalid source map");
      }),
    );

    it.effect("keeps a parser failure short enough to copy into frames", () =>
      Effect.sync(() => {
        expect(invalidMapMessage("bad token")).toBe(
          "Invalid source map: bad token",
        );
        expect(invalidMapMessage(`Unexpected ${"x".repeat(5000)}`)).toBe(
          "Invalid source map",
        );
        expect(invalidMapMessage("é".repeat(95))).toBe("Invalid source map");
      }),
    );
  },
);
