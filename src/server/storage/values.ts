import { Predicate } from "effect";

export const nonEmptyText = (value: unknown): string | undefined =>
  Predicate.isString(value) && value !== "" ? value : undefined;

export const scalarText = (value: unknown): string | undefined => {
  if (Predicate.isString(value)) {
    return value;
  }
  return Predicate.isNumber(value) || Predicate.isBoolean(value)
    ? String(value)
    : undefined;
};

export const record = (value: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) ? Object.fromEntries(Object.entries(value)) : {};
