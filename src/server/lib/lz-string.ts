import { Data, Result } from "effect";

import { utf8Length } from "./bytes.ts";

class LzStringInvalid extends Data.TaggedError("LzStringInvalid") {}

export class LzStringTooLarge extends Data.TaggedError("LzStringTooLarge") {}

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const PADDING = "=";
const SEXTET_BITS = 6;

const SEXTETS: ReadonlyMap<number | undefined, number> = new Map(
  Array.from(`${ALPHABET}${PADDING}`, (char, sextet) => [
    char.codePointAt(0),
    char === PADDING ? 0 : sextet,
  ]),
);

const NARROW_UNIT = 0;
const WIDE_UNIT = 1;
const END = 2;

const bitReader = (text: string) => {
  let at = 0;
  let sextet: number | undefined;
  return (width: number): number | undefined => {
    let value = 0;
    for (let bit = 0; bit < width; bit += 1) {
      const used = at % SEXTET_BITS;
      if (used === 0) {
        sextet = SEXTETS.get(text.codePointAt(at / SEXTET_BITS));
      }
      if (sextet === undefined) {
        return undefined;
      }
      value += ((sextet >> (SEXTET_BITS - 1 - used)) % 2) * 2 ** bit;
      at += 1;
    }
    return value;
  };
};

// The format of compressToBase64 in https://github.com/pieroxy/lz-string.
// Every phrase it refers to is a run of the output so far, so its place is enough.
export const inflateLzString = (
  text: string,
  maxBytes: number,
): Result.Result<string, LzStringInvalid | LzStringTooLarge> => {
  const read = bitReader(text);
  const units = new Uint16Array(maxBytes);
  const starts = [0, 0, 0];
  const ends = [0, 0, 0];
  let length = 0;
  let previous = 0;
  for (;;) {
    let phrase = read(32 - Math.clz32(starts.length));
    if (phrase === END) {
      const inflated = new TextDecoder("utf-16le").decode(
        units.subarray(0, length),
      );
      return utf8Length(inflated) > maxBytes
        ? Result.fail(new LzStringTooLarge())
        : Result.succeed(inflated);
    }
    if (phrase === NARROW_UNIT || phrase === WIDE_UNIT) {
      const unit = read(phrase === NARROW_UNIT ? 8 : 16);
      if (unit === undefined) {
        return Result.fail(new LzStringInvalid());
      }
      units[length] = unit;
      phrase = starts.length;
      starts.push(length);
      ends.push(length + 1);
    }
    if (length > 0) {
      starts.push(previous);
      ends.push(length + 1);
    }
    const start = starts[phrase ?? starts.length];
    const end = ends[phrase ?? ends.length];
    if (start === undefined || end === undefined) {
      return Result.fail(new LzStringInvalid());
    }
    if (length + end - start > maxBytes) {
      return Result.fail(new LzStringTooLarge());
    }
    previous = length;
    for (let from = start; from < end; from += 1) {
      units[length] = units[from] ?? 0;
      length += 1;
    }
  }
};
