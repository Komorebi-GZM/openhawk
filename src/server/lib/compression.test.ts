import { deflateSync, gzipSync } from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { compress, decompress, decompressWithin } from "./compression.ts";

const text = "hello ".repeat(1000);
const bytes = new TextEncoder().encode(text);
const decoded = (output: Uint8Array) => new TextDecoder().decode(output);

const limit = (maxBytes: number) => ({
  maxBytes,
  onTooLarge: (total: number) => `too large: ${total}`,
});

describe("compression", () => {
  it.effect("round-trips gzip and reads node's gzip and deflate", () =>
    Effect.gen(function* test() {
      const gzipped = yield* compress(bytes, "gzip", String);
      expect(gzipped.byteLength).toBeLessThan(bytes.byteLength);
      expect(decoded(yield* decompress(gzipped, "gzip", String))).toBe(text);
      expect(decoded(yield* decompress(gzipSync(bytes), "gzip", String))).toBe(
        text,
      );
      expect(
        decoded(yield* decompress(deflateSync(bytes), "deflate", String)),
      ).toBe(text);
    }),
  );

  it.effect("fails with onError for bytes that aren't the format", () =>
    Effect.gen(function* test() {
      const error = yield* Effect.flip(
        decompress(bytes, "gzip", () => "invalid"),
      );
      expect(error).toBe("invalid");
    }),
  );

  it.effect("allows exactly the limit and refuses one byte more", () =>
    Effect.gen(function* test() {
      const gzipped = gzipSync(bytes);
      const exact = yield* decompressWithin(
        gzipped,
        "gzip",
        String,
        limit(bytes.byteLength),
      );
      expect(exact.byteLength).toBe(bytes.byteLength);
      const error = yield* Effect.flip(
        decompressWithin(gzipped, "gzip", String, limit(bytes.byteLength - 1)),
      );
      expect(error).toMatch(/^too large: \d+$/u);
      expect(Number(error.slice("too large: ".length))).toBeGreaterThan(
        bytes.byteLength - 1,
      );
    }),
  );
});
