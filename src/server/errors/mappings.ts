import { Data } from "effect";

import { lastWhere } from "./search.ts";

export class MappingsError extends Data.TaggedError("MappingsError")<{
  readonly message: string;
}> {}

const FIELDS = 5;
export const SOURCE = 1;
export const ORIGINAL_LINE = 2;
export const ORIGINAL_COLUMN = 3;
export const NAME = 4;
const ABSENT = -1;

export interface Mappings {
  readonly lineStarts: Int32Array;
  readonly segments: Int32Array;
}

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGITS = new Map<string, number>();
for (let value = 0; value < BASE64.length; value += 1) {
  DIGITS.set(BASE64.charAt(value), value);
}
const COMMA = ",";
const SEMICOLON = ";";
const CONTINUE = 32;
const VALUE_BITS = 5;

interface Cursor {
  at: number;
}

const MAX_TEXT_LENGTH = 16_000_000;

export const checkTextLength = (length: number) => {
  if (length > MAX_TEXT_LENGTH) {
    throw new MappingsError({
      message: `The source map's paths or names have more than ${MAX_TEXT_LENGTH} characters in full`,
    });
  }
};

const readVlq = (text: string, cursor: Cursor): number => {
  let value = 0;
  let scale = 1;
  let digit = CONTINUE;
  while (digit >= CONTINUE) {
    const next = DIGITS.get(text.charAt(cursor.at));
    if (next === undefined) {
      throw new MappingsError({
        message: `Invalid source map mappings at ${cursor.at}`,
      });
    }
    digit = next;
    cursor.at += 1;
    value += (digit % CONTINUE) * scale;
    scale *= 2 ** VALUE_BITS;
  }
  const magnitude = Math.floor(value / 2);
  return value % 2 === 1 ? -magnitude : magnitude;
};

const countOf = (text: string, char: string): number => {
  let count = 0;
  let at = text.indexOf(char);
  while (at !== -1) {
    count += 1;
    at = text.indexOf(char, at + 1);
  }
  return count;
};

const atSeparator = (text: string, at: number): boolean =>
  at >= text.length || text[at] === COMMA || text[at] === SEMICOLON;

const sortLine = (segments: Int32Array, from: number, to: number) => {
  if (to - from > 16_384) {
    throw new MappingsError({
      message: "Unsorted source map line exceeds sort budget",
    });
  }
  const rows = [];
  for (let segment = from; segment < to; segment += 1) {
    rows.push(segments.slice(segment * FIELDS, (segment + 1) * FIELDS));
  }
  rows.sort((left, right) => (left[0] ?? 0) - (right[0] ?? 0));
  for (const [offset, row] of rows.entries()) {
    segments.set(row, (from + offset) * FIELDS);
  }
};

const MAX_SEGMENTS = 1_000_000;

export const checkMappingCount = (
  count: number,
  maxSegments = MAX_SEGMENTS,
) => {
  if (count > maxSegments) {
    throw new MappingsError({
      message: `The source map has more than ${maxSegments} mappings`,
    });
  }
};

export const decodeMappings = (
  encoded: string,
  maxSegments = MAX_SEGMENTS,
): Mappings => {
  const lineCount = countOf(encoded, SEMICOLON) + 1;
  const capacity = lineCount + countOf(encoded, COMMA);
  checkMappingCount(capacity, maxSegments);
  const segments = new Int32Array(capacity * FIELDS);
  const lineStarts = new Int32Array(lineCount + 1);
  const state = [0, 0, 0, 0, 0];
  const cursor: Cursor = { at: 0 };
  let count = 0;
  let line = 0;
  let sorted = true;
  while (cursor.at <= encoded.length) {
    if (cursor.at === encoded.length || encoded[cursor.at] === SEMICOLON) {
      if (!sorted) {
        sortLine(segments, lineStarts[line] ?? 0, count);
      }
      line += 1;
      lineStarts[line] = count;
      state[0] = 0;
      sorted = true;
      cursor.at += 1;
      continue;
    }
    if (encoded[cursor.at] === COMMA) {
      cursor.at += 1;
      continue;
    }
    const base = count * FIELDS;
    segments.fill(ABSENT, base + 1, base + FIELDS);
    let field = 0;
    while (field < FIELDS && !atSeparator(encoded, cursor.at)) {
      state[field] = (state[field] ?? 0) + readVlq(encoded, cursor);
      segments[base + field] = state[field] ?? 0;
      field += 1;
    }
    if (!atSeparator(encoded, cursor.at)) {
      throw new MappingsError({
        message: "Expected source map segment separator",
      });
    }
    if (field !== 1 && field !== FIELDS - 1 && field !== FIELDS) {
      throw new MappingsError({
        message: `A source map segment has ${field} fields`,
      });
    }
    if (count > (lineStarts[line] ?? 0)) {
      sorted &&= (segments[base - FIELDS] ?? 0) <= (segments[base] ?? 0);
    }
    count += 1;
  }
  return { lineStarts, segments: segments.subarray(0, count * FIELDS) };
};

export const segmentAt = (
  mappings: Mappings,
  line: number,
  column: number,
): number | undefined => {
  const from = mappings.lineStarts[line];
  const to = mappings.lineStarts[line + 1];
  if (from === undefined || to === undefined) {
    return undefined;
  }
  let found = lastWhere(
    from,
    to - 1,
    (segment) => (mappings.segments[segment * FIELDS] ?? 0) <= column,
  );
  while (
    found !== undefined &&
    found > from &&
    mappings.segments[(found - 1) * FIELDS] === column
  ) {
    found -= 1;
  }
  return found;
};

export const fieldOf = (
  mappings: Mappings,
  segment: number,
  field: number,
): number | undefined => {
  const value = mappings.segments[segment * FIELDS + field];
  return value === undefined || value === ABSENT ? undefined : value;
};

export const byteLengthOf = (mappings: Mappings): number =>
  mappings.lineStarts.buffer.byteLength + mappings.segments.buffer.byteLength;
