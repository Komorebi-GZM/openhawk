import { Data, Result } from "effect";
import { decompress } from "fzstd";

export class ZstdTooLarge extends Data.TaggedError("ZstdTooLarge")<{
  readonly maxBytes: number;
}> {}

export class ZstdInvalid extends Data.TaggedError("ZstdInvalid")<{
  readonly message: string;
}> {}

const FRAME_MAGIC = 0xfd_2f_b5_28;
const SKIPPABLE_MAGIC = 0x18_4d_2a_50;
const SKIPPABLE_MASK = 0xff_ff_ff_f0;
const MAX_BLOCK = 128 * 1024;
const COPY_BUDGET = 1024 * 1024 * 1024;
const MIN_BLOCK_CHARGE = 1024;
const MAX_FRAMES = 1024;
const RAW = 0;
const RLE = 1;
const COMPRESSED = 2;
const DICTIONARY_ID_BYTES = [0, 1, 2, 4] as const;

interface Scan {
  readonly bound: number;
  readonly windowCopies: number;
}

const invalid = (): never => {
  throw new ZstdInvalid({ message: "invalid zstd data" });
};

const readSize = (view: DataView, at: number, bytes: number): number => {
  if (bytes === 1) {
    return view.getUint8(at);
  }
  if (bytes === 2) {
    return view.getUint16(at, true) + 256;
  }
  return bytes === 4
    ? view.getUint32(at, true)
    : Number(view.getBigUint64(at, true));
};

const windowOf = (descriptor: number): number => {
  const base = 2 ** (10 + (descriptor >> 3));
  return base + (base / 8) * (descriptor & 7);
};

interface Frame {
  readonly end: number;
  readonly window: number;
  readonly size: number | undefined;
  readonly blocks: number;
  readonly blockBound: number;
}

const scanBlocks = (
  bytes: Uint8Array,
  start: number,
  window: number,
): Omit<Frame, "size" | "window"> => {
  let at = start;
  let last = 0;
  let blocks = 0;
  let blockBound = 0;
  while (last === 0) {
    if (at + 3 > bytes.length) {
      return invalid();
    }
    const header =
      (bytes[at] ?? 0) |
      ((bytes[at + 1] ?? 0) << 8) |
      ((bytes[at + 2] ?? 0) << 16);
    last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    at += 3 + (type === RLE ? 1 : size);
    if (type !== RAW && type !== RLE && type !== COMPRESSED) {
      return invalid();
    }
    blockBound += Math.max(
      MIN_BLOCK_CHARGE,
      type === COMPRESSED ? Math.min(MAX_BLOCK, window) : size,
    );
    blocks += 1;
  }
  return { end: at, blocks, blockBound };
};

const scanFrame = (bytes: Uint8Array, view: DataView, at: number): Frame => {
  if (at + 5 > bytes.length || view.getUint32(at, true) !== FRAME_MAGIC) {
    return invalid();
  }
  const descriptor = bytes[at + 4] ?? 0;
  const singleSegment = (descriptor >> 5) & 1;
  const sizeFlag = descriptor >> 6;
  const checksum = (descriptor >> 2) & 1;
  if ((descriptor & 8) !== 0) {
    return invalid();
  }
  let next = at + 5;
  const windowDescriptor = singleSegment === 1 ? undefined : bytes[next];
  next += 1 - singleSegment;
  next += DICTIONARY_ID_BYTES[descriptor & 3] ?? 0;
  const sizeBytes = sizeFlag === 0 ? singleSegment : 2 ** sizeFlag;
  if (next + sizeBytes > bytes.length) {
    return invalid();
  }
  const size = sizeBytes === 0 ? undefined : readSize(view, next, sizeBytes);
  const window =
    windowDescriptor === undefined ? (size ?? 0) : windowOf(windowDescriptor);
  const blocks = scanBlocks(bytes, next + sizeBytes, window);
  const end = blocks.end + checksum * 4;
  const inPlace = size !== undefined && (size > 0 || singleSegment === 1);
  return end > bytes.length
    ? invalid()
    : { ...blocks, end, window, size: inPlace ? size : undefined };
};

// https://github.com/101arrowz/fzstd/blob/4527daeb1fd8e5c3cff89262fc0d779593e5f2fd/src/index.ts#L650-L657
const scan = (bytes: Uint8Array, maxBytes: number): Scan => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  let bound = 0;
  let windowCopies = 0;
  let frames = 0;
  while (at < bytes.length) {
    frames += 1;
    if (frames > MAX_FRAMES) {
      throw new ZstdTooLarge({ maxBytes });
    }
    if (
      at + 8 <= bytes.length &&
      (view.getUint32(at, true) & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC
    ) {
      bound += MIN_BLOCK_CHARGE;
      at += 8 + view.getUint32(at + 4, true);
      continue;
    }
    const frame = scanFrame(bytes, view, at);
    if (frame.window > maxBytes || (frame.size ?? 0) > maxBytes) {
      throw new ZstdTooLarge({ maxBytes });
    }
    if (frame.size === undefined) {
      bound += frame.blockBound;
      windowCopies += frame.blocks * frame.window;
    } else {
      bound += Math.max(frame.size, frame.blocks * MIN_BLOCK_CHARGE);
    }
    if (bound > maxBytes + MAX_BLOCK || windowCopies > COPY_BUDGET) {
      throw new ZstdTooLarge({ maxBytes });
    }
    at = frame.end;
  }
  return { bound, windowCopies };
};

const inflate = (bytes: Uint8Array, maxBytes: number): Uint8Array => {
  const { bound, windowCopies } = scan(bytes, maxBytes);
  if (bound > maxBytes + MAX_BLOCK || windowCopies > COPY_BUDGET) {
    throw new ZstdTooLarge({ maxBytes });
  }
  const out = decompress(bytes);
  if (out.byteLength > maxBytes) {
    throw new ZstdTooLarge({ maxBytes });
  }
  return out;
};

export const inflateZstd = (
  bytes: Uint8Array,
  maxBytes: number,
): Result.Result<Uint8Array, ZstdTooLarge | ZstdInvalid> =>
  Result.try({
    try: () => inflate(bytes, maxBytes),
    catch: (error) =>
      error instanceof ZstdTooLarge
        ? error
        : new ZstdInvalid({ message: "invalid zstd data" }),
  });
