import { Data, Effect } from "effect";

import { compress, decompress } from "../lib/compression.ts";

export class GzipError extends Data.TaggedError("GzipError")<{
  readonly cause: unknown;
}> {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (cause: unknown) => new GzipError({ cause });

export const gzipText = (text: string): Effect.Effect<Uint8Array, GzipError> =>
  compress(encoder.encode(text), "gzip", fail);

export const gunzipText = (
  bytes: Uint8Array,
): Effect.Effect<string, GzipError> =>
  decompress(bytes, "gzip", fail).pipe(
    Effect.map((text) => decoder.decode(text)),
  );
