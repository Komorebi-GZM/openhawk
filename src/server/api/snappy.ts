const MAX_LITERAL_BYTES = 0x1_00_00;
const MAX_LITERAL_TAG_BYTES = 3;

const literalTag = (length: number): number[] => {
  const stored = length - 1;
  if (stored < 60) {
    return [stored << 2];
  }
  if (stored < 0x1_00) {
    return [60 << 2, stored];
  }
  return [61 << 2, stored & 0xff, stored >>> 8];
};

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return bytes;
};

export const snappyBlock = (data: Uint8Array): Uint8Array => {
  const preamble = varint(data.byteLength);
  const literals = Math.ceil(data.byteLength / MAX_LITERAL_BYTES);
  const out = new Uint8Array(
    preamble.length + literals * MAX_LITERAL_TAG_BYTES + data.byteLength,
  );
  out.set(preamble);
  let offset = preamble.length;
  for (let from = 0; from < data.byteLength; from += MAX_LITERAL_BYTES) {
    const literal = data.subarray(from, from + MAX_LITERAL_BYTES);
    const tag = literalTag(literal.byteLength);
    out.set(tag, offset);
    out.set(literal, offset + tag.length);
    offset += tag.length + literal.byteLength;
  }
  return out.subarray(0, offset);
};

export const lengthPrefixed = (blocks: readonly Uint8Array[]): Uint8Array => {
  const size = blocks.reduce((sum, block) => sum + 4 + block.byteLength, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const block of blocks) {
    view.setUint32(offset, block.byteLength);
    out.set(block, offset + 4);
    offset += 4 + block.byteLength;
  }
  return out;
};
