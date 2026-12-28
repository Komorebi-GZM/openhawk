import { Effect, Stream } from "effect";

type Format = "gzip" | "deflate";

interface ByteLimit<Failure> {
  readonly maxBytes: number;
  readonly onTooLarge: (bytes: number) => Failure;
}

const SLICE_BYTES = 16 * 1024;

const source = (bytes: Uint8Array): ReadableStream<BufferSource> => {
  let at = 0;
  return new ReadableStream(
    {
      pull: (controller) => {
        if (at >= bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(at, at + SLICE_BYTES));
        at += SLICE_BYTES;
      },
    },
    { highWaterMark: 0 },
  );
};

const through = <Failure>(
  bytes: Uint8Array,
  transform: () => TransformStream<BufferSource, Uint8Array>,
  onError: (cause: unknown) => Failure,
): Stream.Stream<Uint8Array, Failure> =>
  Stream.fromReadableStream({
    evaluate: () => source(bytes).pipeThrough(transform()),
    onError,
  });

export const capped =
  <Failure>(limit: ByteLimit<Failure>) =>
  <Other>(output: Stream.Stream<Uint8Array, Other>) =>
    output.pipe(
      Stream.mapAccumEffect(
        () => 0,
        (total: number, chunk: Uint8Array) => {
          const next = total + chunk.byteLength;
          return next > limit.maxBytes
            ? Effect.fail(limit.onTooLarge(next))
            : Effect.succeed([next, [chunk]] as const);
        },
      ),
    );

export const compress = <Failure>(
  bytes: Uint8Array,
  format: Format,
  onError: (cause: unknown) => Failure,
): Effect.Effect<Uint8Array, Failure> =>
  Stream.mkUint8Array(
    through(bytes, () => new CompressionStream(format), onError),
  );

const decompressStream = <Failure>(
  bytes: Uint8Array,
  format: Format,
  onError: (cause: unknown) => Failure,
): Stream.Stream<Uint8Array, Failure> =>
  through(bytes, () => new DecompressionStream(format), onError);

export const decompress = <Failure>(
  bytes: Uint8Array,
  format: Format,
  onError: (cause: unknown) => Failure,
): Effect.Effect<Uint8Array, Failure> =>
  Stream.mkUint8Array(decompressStream(bytes, format, onError));

export const decompressWithin = <Failure, TooLarge>(
  bytes: Uint8Array,
  format: Format,
  onError: (cause: unknown) => Failure,
  limit: ByteLimit<TooLarge>,
): Effect.Effect<Uint8Array, Failure | TooLarge> =>
  Stream.mkUint8Array(capped(limit)(decompressStream(bytes, format, onError)));
