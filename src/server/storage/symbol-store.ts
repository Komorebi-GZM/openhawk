import { Context, Data } from "effect";
import type { Effect, Option } from "effect";

import type { Blobs } from "./blobs.ts";
import { charge, deleteKeys } from "./blobs.ts";

class SymbolStoreError extends Data.TaggedError("SymbolStoreError")<{
  readonly cause: unknown;
}> {}

export class SymbolStore extends Context.Service<
  SymbolStore,
  {
    readonly put: (
      key: string,
      value: ReadableStream | Uint8Array | string,
    ) => Effect.Effect<void, SymbolStoreError>;
    readonly bytes: (
      key: string,
    ) => Effect.Effect<Option.Option<Uint8Array>, SymbolStoreError>;
    readonly size: (
      key: string,
    ) => Effect.Effect<Option.Option<number>, SymbolStoreError>;
    readonly remove: (
      keys: readonly string[],
    ) => Effect.Effect<void, SymbolStoreError>;
  }
>()("openhawk/SymbolStore") {}

export const symbolSetKey = (projectId: number, id: string): string =>
  `p/${projectId}/symbol-sets/${id}`;

export const uploadKey = (
  projectId: number,
  id: string,
  contentHash: string | undefined,
): string =>
  symbolSetKey(
    projectId,
    contentHash === undefined ? id : `${id}.${contentHash}`,
  );

export const takesHash = (key: string, contentHash: string): boolean => {
  const [, declared] = key.split(".");
  return declared === undefined || declared === contentHash;
};

export const indexKey = (key: string): string => `${key}.index.json`;

const call = charge((cause) => new SymbolStoreError({ cause }));

export const bucketSymbolStore = (blobs: Blobs): SymbolStore["Service"] =>
  SymbolStore.of({
    put: (key, value) => call(blobs.put(key, value)),
    bytes: (key) => call(blobs.get(key)),
    size: (key) => call(blobs.size(key)),
    remove: (keys) =>
      deleteKeys(
        blobs,
        keys.flatMap((key) => [key, indexKey(key)]),
        call,
      ),
  });
