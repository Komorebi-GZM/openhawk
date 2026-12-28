import { spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { constants, zstdCompress, zstdCompressSync } from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";

import { inflateZstd, ZstdInvalid, ZstdTooLarge } from "./zstd.ts";

const MAX = 20 * 1024 * 1024;

const inflated = (bytes: Uint8Array, maxBytes: number) =>
  Result.getOrThrow(inflateZstd(bytes, maxBytes));

const refusal = (bytes: Uint8Array, maxBytes: number) =>
  Result.merge(inflateZstd(bytes, maxBytes));

const RLE_LAST = 0b011;
const RLE_MORE = 0b010;

const rleFrame = (windowDescriptor: number, blocks: number): Uint8Array => {
  const frame = new Uint8Array(6 + blocks * 4);
  frame.set([0x28, 0xb5, 0x2f, 0xfd, 0x00, windowDescriptor]);
  for (let block = 0; block < blocks; block += 1) {
    const at = 6 + block * 4;
    frame.set(
      [(1 << 3) | (block === blocks - 1 ? RLE_LAST : RLE_MORE), 0, 0, 0x61],
      at,
    );
  }
  return frame;
};

const SIXTEEN_MIB_WINDOW = 14 << 3;

// https://github.com/nodejs/node/commit/9b350d80ff22d072be74960f9458f46891f94edf
const withoutContentSize = (input: Uint8Array) =>
  promisify(zstdCompress)(input, {
    params: { [constants.ZSTD_c_contentSizeFlag]: 0 },
  }).then((compressed) => new Uint8Array(compressed));

const body = (bytes: number): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify({ batch: [{ event: "x", text: "y".repeat(bytes) }] }),
  );

const ENDLESS_WEIGHTS = "KLUv/SBATQAAAgECBfADAAAB";

describe("inflateZstd", () => {
  it.each([
    'import { decompress } from "fzstd";',
    'import { createRequire } from "node:module"; const { decompress } = createRequire(import.meta.url)("fzstd");',
  ])("ends on Huffman weights that never use up their bits: %s", (load) => {
    const { signal, stderr } = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `${load} decompress(Buffer.from("${ENDLESS_WEIGHTS}", "base64"));`,
      ],
      { timeout: 4000, cwd: import.meta.dirname, encoding: "utf-8" },
    );
    expect(signal).toBeNull();
    expect(stderr).toContain("invalid zstd data");
  });

  it("refuses a 16 MiB window frame of many one-byte blocks without decoding it", () => {
    const started = performance.now();
    expect(refusal(rleFrame(SIXTEEN_MIB_WINDOW, 20_000), MAX)).toBeInstanceOf(
      ZstdTooLarge,
    );
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("counts the window copies of a frame that declares a content size of zero", () => {
    const frame = rleFrame(SIXTEEN_MIB_WINDOW, 20_000);
    const declared = new Uint8Array(frame.length + 4);
    declared.set([
      0x28,
      0xb5,
      0x2f,
      0xfd,
      0x80,
      SIXTEEN_MIB_WINDOW,
      0,
      0,
      0,
      0,
    ]);
    declared.set(frame.subarray(6), 10);
    const started = performance.now();
    expect(refusal(declared, MAX)).toBeInstanceOf(ZstdTooLarge);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("charges each empty block at least 1 KiB", () => {
    const blocks = 30_000;
    const frame = new Uint8Array(6 + blocks * 3);
    frame.set([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]);
    frame[6 + (blocks - 1) * 3] = 1;
    expect(refusal(frame, MAX)).toBeInstanceOf(ZstdTooLarge);
  });

  it("caps the number of frames", () => {
    const skippable = [0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0];
    const many = new Uint8Array(skippable.length * 2000);
    for (let frame = 0; frame < 2000; frame += 1) {
      many.set(skippable, frame * skippable.length);
    }
    expect(refusal(many, MAX)).toBeInstanceOf(ZstdTooLarge);
  });

  it("refuses a frame whose window is larger than the limit", () => {
    expect(refusal(rleFrame(15 << 3, 1), MAX)).toBeInstanceOf(ZstdTooLarge);
  });

  it("decodes a few one-byte blocks", () => {
    expect(new TextDecoder().decode(inflated(rleFrame(0, 3), MAX))).toBe("aaa");
  });

  it("decodes frames that leave out the content size, as posthog-node's do before Node 26.11", async () => {
    const original = body(5 * 1024 * 1024);
    const compressed = await withoutContentSize(original);
    expect((compressed[4] ?? 0) >> 6).toBe(0);
    expect(inflated(compressed, MAX)).toEqual(original);
  });

  it("decodes frames that declare their content size", () => {
    const original = body(1024 * 1024);
    expect(inflated(new Uint8Array(zstdCompressSync(original)), MAX)).toEqual(
      original,
    );
  });

  it("refuses output over the limit, with or without a declared size", async () => {
    const original = body(MAX + 1);
    expect(
      refusal(new Uint8Array(zstdCompressSync(original)), MAX),
    ).toBeInstanceOf(ZstdTooLarge);
    const streamed = await withoutContentSize(original);
    expect((streamed[4] ?? 0) >> 6).toBe(0);
    expect(refusal(streamed, MAX)).toBeInstanceOf(ZstdTooLarge);
  });

  it("refuses bytes that aren't zstd", () => {
    expect(refusal(new TextEncoder().encode("{}"), MAX)).toBeInstanceOf(
      ZstdInvalid,
    );
  });
});
