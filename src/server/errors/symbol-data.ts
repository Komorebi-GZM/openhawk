import { Data, Result } from "effect";

import { inflateZstd, ZstdTooLarge } from "../lib/zstd.ts";
import { withoutSourcesContent } from "./sources-content.ts";

export class SymbolDataError extends Data.TaggedError("SymbolDataError")<{
  readonly message: string;
}> {}

export interface SourceAndMap {
  readonly minifiedSource: string | undefined;
  readonly sourceMap: string;
}

const MAGIC = new TextEncoder().encode("posthog_error_tracking");
const VERSION_UNCOMPRESSED = 1;
const VERSION_WITH_COMPRESSION = 2;
const SOURCE_AND_MAP = 2;
const NO_COMPRESSION = 0;
const ZSTD = 1;
const U32 = 4;
const U64 = 8;

export const MAX_SYMBOL_DATA_BYTES = 24 * 1024 * 1024;
const MAX_SCOPED_SOURCE_LENGTH = 3 * 1024 * 1024;
const MAX_MAP_BYTES = 8 * 1024 * 1024;

const fail = (message: string) => Result.fail(new SymbolDataError({ message }));

const hasMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= MAGIC.length &&
  MAGIC.every((byte, index) => bytes[index] === byte);

const decompressZstd = (payload: Uint8Array, maxBytes: number) =>
  Result.mapError(
    inflateZstd(payload, maxBytes),
    (error) =>
      new SymbolDataError({
        message:
          error instanceof ZstdTooLarge
            ? `symbol data is larger than ${maxBytes} bytes`
            : "symbol data isn't valid zstd",
      }),
  );

const payloadOf = (
  bytes: Uint8Array,
  maxBytes: number,
): Result.Result<Uint8Array, SymbolDataError> => {
  if (!hasMagic(bytes)) {
    return fail("not a symbol set");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = MAGIC.length + U32 + U32;
  if (bytes.length < header) {
    return fail("symbol set header is cut short");
  }
  const version = view.getUint32(MAGIC.length, true);
  const type = view.getUint32(MAGIC.length + U32, true);
  if (type !== SOURCE_AND_MAP) {
    return fail(`symbol set type ${type} isn't a JavaScript source map`);
  }
  if (version === VERSION_UNCOMPRESSED) {
    return Result.succeed(bytes.subarray(header));
  }
  if (version !== VERSION_WITH_COMPRESSION || bytes.length < header + 1) {
    return fail(`symbol set version ${version} isn't supported`);
  }
  const compression = bytes[header];
  const payload = bytes.subarray(header + 1);
  if (compression === NO_COMPRESSION) {
    return Result.succeed(payload);
  }
  return compression === ZSTD
    ? decompressZstd(payload, maxBytes)
    : fail(`symbol set compression ${String(compression)} isn't supported`);
};

const lengthAt = (
  view: DataView,
  at: number,
): Result.Result<number, SymbolDataError> => {
  if (at + U64 > view.byteLength) {
    return fail("symbol set is cut short");
  }
  const length = view.getBigUint64(at, true);
  return length > BigInt(view.byteLength - at - U64)
    ? fail("symbol set is cut short")
    : Result.succeed(Number(length));
};

export const readSourceAndMap = (
  bytes: Uint8Array,
  maxBytes = MAX_SYMBOL_DATA_BYTES,
): Result.Result<SourceAndMap, SymbolDataError> =>
  Result.gen(function* readSymbolSet() {
    if (bytes.length > maxBytes) {
      return yield* fail(`symbol data is larger than ${maxBytes} bytes`);
    }
    const payload = yield* payloadOf(bytes, maxBytes);
    const view = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    );
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    const sourceLength = yield* lengthAt(view, 0);
    const sourceEnd = U64 + sourceLength;
    const mapLength = yield* lengthAt(view, sourceEnd);
    const mapStart = sourceEnd + U64;
    if (mapStart + mapLength !== payload.length) {
      return yield* fail("symbol set has bytes after the source map");
    }
    const map = withoutSourcesContent(payload.subarray(mapStart));
    if (map.length > MAX_MAP_BYTES) {
      return yield* fail(
        `the source map is larger than ${MAX_MAP_BYTES} bytes without its sources' text`,
      );
    }
    return yield* Result.try({
      try: () => {
        const source = decoder.decode(payload.subarray(U64, sourceEnd));
        return {
          minifiedSource:
            source.length > MAX_SCOPED_SOURCE_LENGTH ? undefined : source,
          sourceMap: decoder.decode(map),
        };
      },
      catch: () =>
        new SymbolDataError({ message: "symbol set isn't valid UTF-8" }),
    });
  });
