import { Predicate } from "effect";

import { utf8Length } from "../../server/lib/bytes.ts";

// https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/jsonb_util.c
const HEADER = 4;
const ENTRY = 4;
const ALIGNMENT = 4;
// https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/numeric.c
const NUMERIC_GROUP = 4;
const ONE_GROUP = 10_000;
const SHORT_NUMERIC = 6;
const LONG_NUMERIC = 8;
const SHORT_SCALE = 63;
const SHORT_WEIGHT = { min: -64, max: 63 };

const numericBytes = (value: number): number => {
  if (value === 0) {
    return SHORT_NUMERIC;
  }
  const size = Math.abs(value);
  if (Number.isInteger(size) && size < ONE_GROUP) {
    return SHORT_NUMERIC + 2;
  }
  const [mantissa = "", exponent = "0"] = size.toExponential().split("e");
  const digits = mantissa.replace(".", "").length;
  const highest = Number(exponent);
  const lowest = highest - digits + 1;
  const weight = Math.floor(highest / NUMERIC_GROUP);
  const groups = weight - Math.floor(lowest / NUMERIC_GROUP) + 1;
  const short =
    -lowest <= SHORT_SCALE &&
    weight >= SHORT_WEIGHT.min &&
    weight <= SHORT_WEIGHT.max;
  return (short ? SHORT_NUMERIC : LONG_NUMERIC) + 2 * groups;
};

const aligned = (offset: number) => Math.ceil(offset / ALIGNMENT) * ALIGNMENT;

const SHORT_TEXT = 64;
const LAST_ASCII = 0x7f;

const textBytes = (text: string): number => {
  if (text.length > SHORT_TEXT) {
    return utf8Length(text);
  }
  for (let index = 0; index < text.length; index += 1) {
    if ((text.codePointAt(index) ?? 0) > LAST_ASCII) {
      return utf8Length(text);
    }
  }
  return text.length;
};

const encoder = new TextEncoder();

const byBytes = (left: string, right: string): number => {
  const rights = encoder.encode(right);
  for (const [index, byte] of encoder.encode(left).entries()) {
    const other = rights[index] ?? 0;
    if (byte !== other) {
      return byte - other;
    }
  }
  return 0;
};

interface Member {
  readonly key: string;
  readonly bytes: number;
  readonly value: unknown;
}

const byStoredOrder = (left: Member, right: Member): number => {
  if (left.bytes !== right.bytes) {
    return left.bytes - right.bytes;
  }
  if (left.bytes > left.key.length || right.bytes > right.key.length) {
    return byBytes(left.key, right.key);
  }
  return left.key < right.key ? -1 : 1;
};

const endOf = (value: unknown, start: number): number => {
  if (typeof value === "string") {
    return start + textBytes(value);
  }
  if (typeof value === "number") {
    return aligned(start) + numericBytes(value);
  }
  if (Array.isArray(value)) {
    let end = aligned(start) + HEADER + ENTRY * value.length;
    for (const item of value) {
      end = endOf(item, end);
    }
    return end;
  }
  if (Predicate.isObject(value)) {
    const members = Object.entries(value)
      .map(([key, item]) => ({ key, bytes: textBytes(key), value: item }))
      .toSorted(byStoredOrder);
    let end = aligned(start) + HEADER + 2 * ENTRY * members.length;
    for (const { bytes } of members) {
      end += bytes;
    }
    for (const member of members) {
      end = endOf(member.value, end);
    }
    return end;
  }
  return start;
};

export const EMPTY_JSONB_BYTES = 2 * HEADER;

export const memberBytes = (key: string, value: unknown): number =>
  2 * ENTRY + textBytes(key) + endOf(value, 0);
