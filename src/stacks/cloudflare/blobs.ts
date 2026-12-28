import { Effect, Option } from "effect";

import type { BlobBody, Blobs } from "../../server/storage/blobs.ts";
import { BlobUnavailable } from "../../server/storage/blobs.ts";
import { bucketReplayStore } from "../../server/storage/replay-store.ts";
import { bucketSymbolStore } from "../../server/storage/symbol-store.ts";

const unavailable = <Value>(run: () => Promise<Value>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new BlobUnavailable({ cause }),
  });

interface R2Calls {
  readonly put: (key: string, value: BlobBody) => Promise<unknown>;
  readonly get: (
    key: string,
  ) => Promise<{ readonly arrayBuffer: () => Promise<ArrayBuffer> } | null>;
  readonly head: (key: string) => Promise<{ readonly size: number } | null>;
  readonly list: (options: {
    readonly prefix: string;
    readonly limit: number;
    readonly startAfter?: string;
  }) => Promise<{
    readonly objects: readonly {
      readonly key: string;
      readonly size: number;
    }[];
    readonly truncated: boolean;
  }>;
  readonly delete: (keys: string[]) => Promise<void>;
}

export const r2Blobs = (bucket: R2Calls): Blobs => ({
  put: (key, body) => Effect.asVoid(unavailable(() => bucket.put(key, body))),
  get: (key) =>
    Effect.flatMap(
      unavailable(() => bucket.get(key)),
      (object) =>
        object === null
          ? Effect.succeedNone
          : unavailable(() => object.arrayBuffer()).pipe(
              Effect.map((buffer) => Option.some(new Uint8Array(buffer))),
            ),
    ),
  size: (key) =>
    Effect.map(
      unavailable(() => bucket.head(key)),
      (head) => Option.fromNullishOr(head?.size),
    ),
  list: (options) =>
    Effect.map(
      unavailable(() => bucket.list(options)),
      (page) => ({
        objects: page.objects.map(({ key, size }) => ({ key, size })),
        truncated: page.truncated,
      }),
    ),
  remove: (keys) => unavailable(() => bucket.delete([...keys])),
});

export const blobStores = (env: Env) => ({
  replays: bucketReplayStore(r2Blobs(env.REPLAYS)),
  symbols: bucketSymbolStore(r2Blobs(env.SYMBOLS)),
});
