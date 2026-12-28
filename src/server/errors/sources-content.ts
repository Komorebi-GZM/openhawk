const encoder = new TextEncoder();
const KEY = encoder.encode('"sourcesContent"');
const NULL = encoder.encode("null");
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const OPEN_LIST = 0x5b;
const CLOSE_LIST = 0x5d;
const SPACES = new Set([0x20, 0x09, 0x0a, 0x0d]);

const startsWith = (bytes: Uint8Array, at: number, text: Uint8Array): boolean =>
  text.every((byte, index) => bytes[at + index] === byte);

const skipSpaces = (bytes: Uint8Array, from: number): number => {
  let at = from;
  while (SPACES.has(bytes[at] ?? 0)) {
    at += 1;
  }
  return at;
};

const isEscaped = (bytes: Uint8Array, at: number): boolean => {
  let before = at;
  while (bytes[before - 1] === BACKSLASH) {
    before -= 1;
  }
  return (at - before) % 2 === 1;
};

const stringEnd = (bytes: Uint8Array, start: number): number => {
  let end = bytes.indexOf(QUOTE, start + 1);
  while (end !== -1 && isEscaped(bytes, end)) {
    end = bytes.indexOf(QUOTE, end + 1);
  }
  return end === -1 ? bytes.length : end + 1;
};

const textsEnd = (bytes: Uint8Array, start: number): number | undefined => {
  if (bytes[start] !== OPEN_LIST) {
    return undefined;
  }
  let at = skipSpaces(bytes, start + 1);
  if (bytes[at] === CLOSE_LIST) {
    return at + 1;
  }
  while (at < bytes.length) {
    if (bytes[at] === QUOTE) {
      at = stringEnd(bytes, at);
    } else if (startsWith(bytes, at, NULL)) {
      at += NULL.length;
    } else {
      return undefined;
    }
    at = skipSpaces(bytes, at);
    if (bytes[at] === CLOSE_LIST) {
      return at + 1;
    }
    if (bytes[at] !== COMMA) {
      return undefined;
    }
    at = skipSpaces(bytes, at + 1);
  }
  return undefined;
};

export const withoutSourcesContent = (map: Uint8Array): Uint8Array => {
  let kept: Uint8Array | undefined;
  let length = 0;
  let from = 0;
  const keep = (bytes: Uint8Array, part: Uint8Array) => {
    bytes.set(part, length);
    length += part.length;
  };
  let at = map.indexOf(QUOTE);
  while (at !== -1) {
    let next = stringEnd(map, at);
    if (next - at === KEY.length && startsWith(map, at, KEY)) {
      const colon = skipSpaces(map, next);
      const value = skipSpaces(map, colon + 1);
      const end = map[colon] === COLON ? textsEnd(map, value) : undefined;
      if (end !== undefined && end - value > NULL.length) {
        kept ??= new Uint8Array(map.length);
        keep(kept, map.subarray(from, value));
        keep(kept, NULL);
        from = end;
        next = end;
      }
    }
    at = map.indexOf(QUOTE, next);
  }
  if (kept === undefined) {
    return map;
  }
  keep(kept, map.subarray(from));
  return kept.subarray(0, length);
};
