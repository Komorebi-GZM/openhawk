import { Deferred, Effect, Exit, Option } from "effect";

import type { BlobBody, BlobPage, Blobs } from "../storage/blobs.ts";
import { BlobUnavailable, MAX_DELETE, MAX_PAGE } from "../storage/blobs.ts";

interface MemoryBucket extends Blobs {
  readonly objects: Map<string, Uint8Array | string>;
  readonly control: {
    failing: boolean;
    deletesLeft: number;
    beforePut: (() => Promise<void>) | undefined;
  };
  readonly calls: { deletes: number[] };
}

const compareKeys = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const encoder = new TextEncoder();

const bytesOf = (value: Uint8Array | string): Uint8Array =>
  typeof value === "string" ? encoder.encode(value) : value;

const readAll = async (value: BlobBody): Promise<Uint8Array> =>
  value instanceof ReadableStream
    ? new Uint8Array(await new Response(value).arrayBuffer())
    : new Uint8Array(bytesOf(value));

const unavailable = <Value>(run: () => Promise<Value>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new BlobUnavailable({ cause }),
  });

export const memoryBucket = (): MemoryBucket => {
  const objects = new Map<string, Uint8Array | string>();
  const control: MemoryBucket["control"] = {
    failing: false,
    deletesLeft: Number.POSITIVE_INFINITY,
    beforePut: undefined,
  };
  const calls = { deletes: new Array<number>() };
  const check = (): void => {
    if (control.failing) {
      throw new Error("bucket unavailable");
    }
  };
  return {
    objects,
    control,
    calls,
    put: (key, value) =>
      unavailable(async () => {
        check();
        await control.beforePut?.();
        objects.set(key, await readAll(value));
      }),
    get: (key) =>
      unavailable(async () => {
        check();
        const value = objects.get(key);
        return value === undefined
          ? Option.none()
          : Option.some(new Uint8Array(bytesOf(value)));
      }),
    size: (key) =>
      unavailable(async () => {
        check();
        const value = objects.get(key);
        return value === undefined
          ? Option.none()
          : Option.some(bytesOf(value).byteLength);
      }),
    list: (options) =>
      unavailable(async (): Promise<BlobPage> => {
        check();
        const { prefix, startAfter } = options;
        const limit = Math.min(options.limit, MAX_PAGE);
        const keys = [...objects.keys()]
          .filter(
            (key) =>
              key.startsWith(prefix) &&
              (startAfter === undefined || key > startAfter),
          )
          .toSorted(compareKeys);
        return {
          objects: keys.slice(0, limit).map((key) => ({
            key,
            size: bytesOf(objects.get(key) ?? "").byteLength,
          })),
          truncated: keys.length > limit,
        };
      }),
    remove: (keys) =>
      unavailable(async () => {
        check();
        if (control.deletesLeft <= 0) {
          throw new Error("bucket unavailable");
        }
        control.deletesLeft -= 1;
        if (keys.length > MAX_DELETE) {
          throw new Error(`delete takes at most ${MAX_DELETE} keys`);
        }
        calls.deletes.push(keys.length);
        for (const key of keys) {
          objects.delete(key);
        }
      }),
  };
};

const rateLimited = (): BlobUnavailable =>
  new BlobUnavailable({
    cause: new Error(
      "put: Reduce your concurrent request rate for the same object. (10058)",
    ),
  });

export const refusingWrites = (blobs: Blobs): Blobs => ({
  ...blobs,
  put: () => Effect.fail(rateLimited()),
});

export const oneWriterPerKey = (blobs: Blobs): Blobs => {
  const writing = new Set<string>();
  const second = Deferred.makeUnsafe<void>();
  return {
    ...blobs,
    put: (key, value) =>
      Effect.suspend(() => {
        if (writing.has(key)) {
          return Deferred.done(second, Exit.void).pipe(
            Effect.andThen(Effect.fail(rateLimited())),
          );
        }
        writing.add(key);
        return Deferred.await(second).pipe(
          Effect.andThen(blobs.put(key, value)),
          Effect.ensuring(Effect.sync(() => writing.delete(key))),
        );
      }),
  };
};
