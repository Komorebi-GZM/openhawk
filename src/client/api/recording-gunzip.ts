import { Data } from "effect";
import { Gunzip, gunzipSync, strFromU8 } from "fflate";

const MAX_FIELD_BYTES = 32 * 1024 * 1024;
const MAX_RECORDING_BYTES = 256 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 4 * 1024 * 1024;
const COMPRESSED_PIECE = 16 * 1024;
const GZIP_TRAILER = 4;

export class RecordingTooLarge extends Data.TaggedError("RecordingTooLarge") {
  public override readonly message = "This recording is too large to play.";
}

const tooLarge = () => new RecordingTooLarge();

export class Budget {
  private left: number;

  public constructor(bytes: number = MAX_RECORDING_BYTES) {
    this.left = bytes;
  }

  public spend(bytes: number): void {
    if (bytes > this.left) {
      throw tooLarge();
    }
    this.left -= bytes;
  }
}

// https://www.rfc-editor.org/rfc/rfc1952#section-2.3.1
const statedSize = (bytes: Uint8Array): number =>
  bytes.length < GZIP_TRAILER
    ? 0
    : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
        bytes.length - GZIP_TRAILER,
        true,
      );

const gunzipSmall = (bytes: Uint8Array, budget: Budget): string => {
  const size = statedSize(bytes);
  if (size > MAX_FIELD_BYTES) {
    throw tooLarge();
  }
  budget.spend(size);
  const text = gunzipSync(bytes, { out: new Uint8Array(size + 1) });
  if (text.length > size) {
    throw tooLarge();
  }
  return strFromU8(text);
};

export const gunzipText = (bytes: Uint8Array, budget: Budget): string => {
  if (bytes.length <= COMPRESSED_PIECE) {
    return gunzipSmall(bytes, budget);
  }
  if (bytes.length > MAX_COMPRESSED_BYTES) {
    throw tooLarge();
  }
  const field = new Budget(MAX_FIELD_BYTES);
  const decoder = new TextDecoder();
  let text = "";
  const gunzip = new Gunzip((part, isLast) => {
    field.spend(part.length);
    budget.spend(part.length);
    text += decoder.decode(part, { stream: !isLast });
  });
  for (let at = 0; at < bytes.length; at += COMPRESSED_PIECE) {
    const end = at + COMPRESSED_PIECE;
    gunzip.push(bytes.subarray(at, end), end >= bytes.length);
  }
  return text;
};
