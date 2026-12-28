import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { Scope } from "effect";

import type { BlobPage, Blobs } from "./blobs.ts";
import { BlobUnavailable, MAX_DELETE, MAX_PAGE } from "./blobs.ts";

export interface BlobsUnderTest {
  readonly open: Effect.Effect<
    { readonly blobs: Blobs; readonly down: Blobs },
    never,
    Scope.Scope
  >;
}

const everyByte = () =>
  Uint8Array.from({ length: 256 }, (_item, index) => index);

const ascending = Array.from({ length: 256 }, (_item, index) => index);

const textOf = (stored: Option.Option<Uint8Array>) =>
  Option.map(stored, (bytes) => new TextDecoder().decode(bytes));

const streamOf = (chunks: readonly string[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });

const keysAfter = (
  blobs: Blobs,
  prefix: string,
  limit: number,
): Effect.Effect<{ keys: string[]; pages: BlobPage[] }, unknown> =>
  Effect.gen(function* () {
    const pages: BlobPage[] = [];
    let after: string | undefined;
    for (;;) {
      const startAfter = after;
      const page = yield* blobs.list({
        prefix,
        limit,
        ...(startAfter === undefined ? {} : { startAfter }),
      });
      pages.push(page);
      after = page.objects.at(-1)?.key;
      if (!page.truncated || after === undefined) {
        return {
          keys: pages.flatMap((each) =>
            each.objects.map((object) => object.key),
          ),
          pages,
        };
      }
    }
  });

const putAll = (blobs: Blobs, keys: readonly string[]) =>
  Effect.forEach(keys, (key) => blobs.put(key, key), {
    concurrency: 16,
    discard: true,
  });

export const blobsContract = (under: BlobsUnderTest) => {
  const test = <Value>(
    name: string,
    body: (blobs: Blobs, down: Blobs) => Effect.Effect<Value, unknown>,
  ) => {
    it.effect(
      name,
      () =>
        Effect.scoped(
          Effect.flatMap(under.open, ({ blobs, down }) => body(blobs, down)),
        ),
      60_000,
    );
  };

  test("gives back every byte that was put", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("bytes", everyByte());
      const stored = yield* blobs.get("bytes");
      expect(Option.map(stored, (bytes) => [...bytes])).toEqual(
        Option.some(ascending),
      );
      expect(yield* blobs.size("bytes")).toEqual(Option.some(256));
    }));

  test("stores text as UTF-8 and reports its size in bytes", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("text", "héllo, 世界");
      const stored = yield* blobs.get("text");
      expect(Option.map(stored, (bytes) => [...bytes])).toEqual(
        Option.some([
          0x68, 0xc3, 0xa9, 0x6c, 0x6c, 0x6f, 0x2c, 0x20, 0xe4, 0xb8, 0x96,
          0xe7, 0x95, 0x8c,
        ]),
      );
      expect(yield* blobs.size("text")).toEqual(Option.some(14));
    }));

  test("stores a stream body whole", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("streamed", streamOf(["first ", "second ", "third"]));
      expect(textOf(yield* blobs.get("streamed"))).toEqual(
        Option.some("first second third"),
      );
      expect(yield* blobs.size("streamed")).toEqual(Option.some(18));
    }));

  test("stores every byte of a binary stream", (blobs) =>
    Effect.gen(function* () {
      const bytes = everyByte();
      yield* blobs.put(
        "binary-stream",
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(bytes.slice(0, 100));
            controller.enqueue(bytes.slice(100));
            controller.close();
          },
        }),
      );
      const stored = yield* blobs.get("binary-stream");
      expect(Option.map(stored, (read) => [...read])).toEqual(
        Option.some(ascending),
      );
      expect(yield* blobs.size("binary-stream")).toEqual(Option.some(256));
    }));

  test("stores an empty blob as present with size zero", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("empty", "");
      expect(
        Option.map(yield* blobs.get("empty"), (bytes) => bytes.length),
      ).toEqual(Option.some(0));
      expect(yield* blobs.size("empty")).toEqual(Option.some(0));
    }));

  test("reads many keys at once, each its own blob", (blobs) =>
    Effect.gen(function* () {
      const keys = ["r/1", "r/2", "r/3", "r/4", "r/5", "r/6"];
      yield* Effect.forEach(keys, (key) => blobs.put(key, `body of ${key}`), {
        discard: true,
      });
      const read = yield* Effect.forEach(keys, (key) => blobs.get(key), {
        concurrency: "unbounded",
      });
      expect(read.map((stored) => textOf(stored))).toEqual([
        Option.some("body of r/1"),
        Option.some("body of r/2"),
        Option.some("body of r/3"),
        Option.some("body of r/4"),
        Option.some("body of r/5"),
        Option.some("body of r/6"),
      ]);
    }));

  test("answers None for a key that was never put", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("present", "x");
      expect(yield* blobs.get("absent")).toEqual(Option.none());
      expect(yield* blobs.size("absent")).toEqual(Option.none());
      expect(yield* blobs.get("presen")).toEqual(Option.none());
    }));

  test("replaces a blob that is put twice", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("twice", "first version");
      yield* blobs.put("twice", "second");
      expect(textOf(yield* blobs.get("twice"))).toEqual(Option.some("second"));
      expect(yield* blobs.size("twice")).toEqual(Option.some(6));
    }));

  test("lists only the prefix, in byte order, with each size", (blobs) =>
    Effect.gen(function* () {
      yield* blobs.put("p/b", "bb");
      yield* blobs.put("p/a/1", "a");
      yield* blobs.put("p/Z", "zzz");
      yield* blobs.put("p/10", "");
      yield* blobs.put("p/9", "nine");
      yield* blobs.put("p", "outside");
      yield* blobs.put("p2/a", "outside");
      yield* blobs.put("q/a", "outside");
      const page = yield* blobs.list({ prefix: "p/", limit: 10 });
      expect(page).toEqual({
        objects: [
          { key: "p/10", size: 0 },
          { key: "p/9", size: 4 },
          { key: "p/Z", size: 3 },
          { key: "p/a/1", size: 1 },
          { key: "p/b", size: 2 },
        ],
        truncated: false,
      });
    }));

  test("starts a page after the given key", (blobs) =>
    Effect.gen(function* () {
      yield* putAll(blobs, ["s/a", "s/b", "s/c", "s/d"]);
      const page = yield* blobs.list({
        prefix: "s/",
        limit: 2,
        startAfter: "s/b",
      });
      expect(page.objects.map((object) => object.key)).toEqual(["s/c", "s/d"]);
      expect(page.truncated).toBe(false);
      const between = yield* blobs.list({
        prefix: "s/",
        limit: 10,
        startAfter: "s/bb",
      });
      expect(between.objects.map((object) => object.key)).toEqual([
        "s/c",
        "s/d",
      ]);
    }));

  test("pages through a prefix a few keys at a time", (blobs) =>
    Effect.gen(function* () {
      const expected = Array.from(
        { length: 11 },
        (_item, index) => `few/${String(index).padStart(2, "0")}`,
      );
      yield* putAll(blobs, expected.toReversed());
      yield* blobs.put("fex", "outside");
      const paged = yield* keysAfter(blobs, "few/", 3);
      expect(paged.pages.map((page) => page.objects.length)).toEqual([
        3, 3, 3, 2,
      ]);
      expect(paged.pages.map((page) => page.truncated)).toEqual([
        true,
        true,
        true,
        false,
      ]);
      expect(paged.keys).toEqual(expected);
    }));

  test("fills a page of the largest size and continues after it", (blobs) =>
    Effect.gen(function* () {
      const expected = Array.from(
        { length: 1001 },
        (_item, index) => `many/${String(index).padStart(5, "0")}`,
      );
      yield* putAll(blobs, expected);
      expect(MAX_PAGE).toBe(1000);
      const full = yield* keysAfter(blobs, "many/", MAX_PAGE);
      expect(full.pages.map((page) => page.objects.length)).toEqual([1000, 1]);
      expect(full.keys).toEqual(expected);
    }));

  test("removes the given keys, a full batch at once, and ignores missing ones", (blobs) =>
    Effect.gen(function* () {
      const batch = Array.from(
        { length: 1000 },
        (_item, index) => `gone/${String(index).padStart(4, "0")}`,
      );
      yield* putAll(blobs, [...batch, "kept/1", "kept/2"]);
      yield* blobs.remove(batch);
      expect(MAX_DELETE).toBe(batch.length);
      yield* blobs.remove(["never-put", "kept/1"]);
      expect((yield* keysAfter(blobs, "gone/", MAX_PAGE)).keys).toEqual([]);
      expect((yield* keysAfter(blobs, "", MAX_PAGE)).keys).toEqual(["kept/2"]);
      expect(yield* blobs.get("kept/1")).toEqual(Option.none());
      expect(yield* blobs.size("kept/1")).toEqual(Option.none());
      yield* blobs.remove(["kept/2"]);
      expect(yield* blobs.get("kept/2")).toEqual(Option.none());
      expect((yield* keysAfter(blobs, "", MAX_PAGE)).keys).toEqual([]);
    }));

  test("fails every call with BlobUnavailable when the store is down", (_blobs, down) =>
    Effect.gen(function* () {
      const failures = yield* Effect.all(
        [
          down.put("k", "v"),
          down.get("k"),
          down.size("k"),
          down.list({ prefix: "", limit: 1 }),
          down.remove(["k"]),
        ].map((call) => Effect.flip(call)),
      );
      expect(
        failures.map(
          (failure) =>
            failure instanceof BlobUnavailable &&
            failure.cause instanceof Error,
        ),
      ).toEqual([true, true, true, true, true]);
    }));
};
