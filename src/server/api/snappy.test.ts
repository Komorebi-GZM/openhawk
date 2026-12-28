import { describe, expect, it } from "@effect/vitest";

import { lengthPrefixed, snappyBlock } from "./snappy.ts";

const decodeLiterals = (block: Uint8Array): Uint8Array => {
  let offset = 0;
  let length = 0;
  let shift = 1;
  let byte = 0x80;
  while (byte >= 0x80) {
    byte = block[offset] ?? 0;
    length += (byte & 0x7f) * shift;
    shift *= 0x80;
    offset += 1;
  }
  const out = new Uint8Array(length);
  let written = 0;
  while (offset < block.byteLength) {
    const tag = block[offset] ?? 0;
    expect(tag & 3).toBe(0);
    let size = tag >>> 2;
    offset += 1;
    if (size >= 60) {
      const extra = size - 59;
      size = 0;
      for (let index = 0; index < extra; index += 1) {
        size += (block[offset + index] ?? 0) * 2 ** (8 * index);
      }
      offset += extra;
    }
    size += 1;
    out.set(block.subarray(offset, offset + size), written);
    written += size;
    offset += size;
  }
  expect(written).toBe(length);
  return out;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("snappyBlock", () => {
  it("writes the length and the bytes as literals", () => {
    expect([...snappyBlock(encoder.encode("hi"))]).toEqual([
      2,
      1 << 2,
      ...encoder.encode("hi"),
    ]);
    expect([...snappyBlock(new Uint8Array())]).toEqual([0]);
  });

  it("round-trips short, medium and multi-literal data", () => {
    for (const size of [1, 60, 61, 256, 257, 65_536, 200_000]) {
      const data = encoder.encode("x".repeat(size));
      expect(decodeLiterals(snappyBlock(data))).toEqual(data);
    }
  });
});

describe("lengthPrefixed", () => {
  it("puts each block behind its 4-byte big-endian length", () => {
    const blocks = [encoder.encode("ab"), encoder.encode("c")];
    const out = lengthPrefixed(blocks);
    expect([...out]).toEqual([0, 0, 0, 2, 97, 98, 0, 0, 0, 1, 99]);
    expect(decoder.decode(out.subarray(4, 6))).toBe("ab");
  });
});
