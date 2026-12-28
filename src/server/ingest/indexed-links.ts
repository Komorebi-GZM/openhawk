import { utf8Length } from "../lib/bytes.ts";

const MAX_INDEX_TEXT_BYTES = 1600;
export const within = (value: string, bytes = MAX_INDEX_TEXT_BYTES) =>
  value.length <= bytes && utf8Length(value) <= bytes;

export const fitsCodePoints = (value: string, limit: number) =>
  value.length <= limit || (value.match(/./gsu)?.length ?? 0) <= limit;
