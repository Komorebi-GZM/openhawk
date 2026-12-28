import { Predicate } from "effect";

import { isJsonRecord } from "../lib/json.ts";

const TRUE_WORDS = new Set(["true", "t", "yes", "y", "on"]);
const FALSE_WORDS = new Set(["false", "f", "no", "n", "off"]);

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/u;

const flag = (value: unknown): boolean | null | undefined => {
  if (Predicate.isNullish(value)) {
    return null;
  }
  if (Predicate.isBoolean(value)) {
    return value;
  }
  if (Predicate.isNumber(value)) {
    return Number.isFinite(value) ? value !== 0 : undefined;
  }
  if (!Predicate.isString(value)) {
    return undefined;
  }
  const word = value.trim().toLowerCase();
  if (word === "") {
    return null;
  }
  if (TRUE_WORDS.has(word)) {
    return true;
  }
  if (FALSE_WORDS.has(word)) {
    return false;
  }
  const number = DECIMAL.test(word) ? Number(word) : Number.NaN;
  return Number.isFinite(number) ? number !== 0 : undefined;
};

export const OPTION_PROPERTIES = {
  process_person_profile: "$process_person_profile",
  cookieless_mode: "$cookieless_mode",
  disable_skew_correction: "$ignore_sent_at",
} as const;

export interface Options {
  readonly flags: Readonly<Record<string, boolean>>;
  readonly productTourId: string | undefined;
}

export const readOptions = (value: unknown): Options | undefined => {
  if (value === undefined || value === null) {
    return { flags: {}, productTourId: undefined };
  }
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const flags: Record<string, boolean> = {};
  for (const key of Object.keys(OPTION_PROPERTIES)) {
    const parsed = flag(value[key]);
    if (parsed === undefined) {
      return undefined;
    }
    if (parsed !== null) {
      flags[key] = parsed;
    }
  }
  const tour = value["product_tour_id"];
  if (tour === undefined || tour === null) {
    return { flags, productTourId: undefined };
  }
  if (typeof tour === "string") {
    return {
      flags,
      productTourId: tour.trim() === "" ? undefined : tour,
    };
  }
  return typeof tour === "number" && Number.isInteger(tour)
    ? { flags, productTourId: String(tour) }
    : undefined;
};
