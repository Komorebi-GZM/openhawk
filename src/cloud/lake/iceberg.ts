import { Data, Effect } from "effect";
import type { AsyncBuffer } from "hyparquet";
import type { icebergManifests } from "icebird";
import type { loadPriorManifests } from "icebird/src/write/snapshot.js";

import type { LakeBucket } from "./lake.ts";

export type TableMetadata = Parameters<typeof loadPriorManifests>[0];
export type Resolver = Parameters<typeof loadPriorManifests>[1];
export type ManifestEntry = Awaited<
  ReturnType<typeof icebergManifests>
>[number]["entries"][number];
export type DataFile = ManifestEntry["data_file"];

export class LakeTableError extends Data.TaggedError("LakeTableError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const tableError = (message: string) => (cause: unknown) =>
  new LakeTableError({
    message: `${message}: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

export const keyOf = (bucketName: string, path: string): string => {
  const prefix = `s3://${bucketName}/`;
  if (!path.startsWith(prefix)) {
    throw new Error(`${path} isn't in the lake bucket ${bucketName}`);
  }
  return path.slice(prefix.length);
};

const readRange = (
  bucket: LakeBucket,
  key: string,
  offset: number,
  length: number,
) =>
  Effect.tryPromise({
    try: () => bucket.get(key, { range: { offset, length } }),
    catch: tableError(`couldn't read ${key}`),
  }).pipe(
    Effect.flatMap((body) =>
      body === null
        ? Effect.fail(new LakeTableError({ message: `${key} is gone` }))
        : Effect.tryPromise({
            try: () => body.arrayBuffer(),
            catch: tableError(`couldn't read ${key}`),
          }),
    ),
  );

const sizeOf = (bucket: LakeBucket, key: string) =>
  Effect.tryPromise({
    try: () => bucket.head(key),
    catch: tableError(`couldn't find ${key}`),
  }).pipe(
    Effect.flatMap((head) =>
      head === null
        ? Effect.fail(new LakeTableError({ message: `${key} is gone` }))
        : Effect.succeed(head.size),
    ),
  );

const toIcebird = <Value>(effect: Effect.Effect<Value, LakeTableError>) =>
  Effect.runPromise(effect);

const bucketFile = (
  bucket: LakeBucket,
  key: string,
  byteLength: number,
): AsyncBuffer => ({
  byteLength,
  slice: (start, end) =>
    toIcebird(readRange(bucket, key, start, (end ?? byteLength) - start)),
});

export const bucketResolver = (
  bucket: LakeBucket,
  bucketName: string,
): Resolver => ({
  reader: (path, byteLength) => {
    const key = keyOf(bucketName, path);
    return byteLength === undefined
      ? toIcebird(
          Effect.map(sizeOf(bucket, key), (size) =>
            bucketFile(bucket, key, size),
          ),
        )
      : bucketFile(bucket, key, byteLength);
  },
});
