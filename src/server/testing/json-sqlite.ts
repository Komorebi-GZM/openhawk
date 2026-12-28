import type { DatabaseSync } from "node:sqlite";

type SqlValue = string | number | bigint | Uint8Array | null;

const WHOLE = /^[+-]?\d+$/u;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu;
const INT64 = 2n ** 63n;

const inInt64 = (value: bigint) =>
  value >= -INT64 && value < INT64 ? value : null;

const jsonAt = (json: SqlValue, path: readonly SqlValue[]): unknown => {
  let value: unknown;
  try {
    value = JSON.parse(String(json));
  } catch {
    return undefined;
  }
  for (const key of path) {
    value =
      typeof value === "object" &&
      value !== null &&
      Object.hasOwn(value, String(key))
        ? Reflect.get(value, String(key))
        : undefined;
  }
  return value;
};

const BOOLEANS = new Map<unknown, number>([
  [true, 1],
  ["true", 1],
  [false, 0],
  ["false", 0],
]);

const GETTERS: Readonly<Record<string, (value: unknown) => SqlValue>> = {
  json_get_str: (value) => (typeof value === "string" ? value : null),
  json_get_int: (value) => {
    if (typeof value === "string") {
      return WHOLE.test(value) ? inInt64(BigInt(value.replace("+", ""))) : null;
    }
    return typeof value === "number" && Number.isInteger(value)
      ? inInt64(BigInt(value))
      : null;
  },
  json_get_float: (value) => {
    if (typeof value === "string") {
      return NUMBER.test(value) ? Number(value) : null;
    }
    return typeof value === "number" ? value : null;
  },
  json_get_bool: (value) => BOOLEANS.get(value) ?? null,
  json_get_array: (value) =>
    Array.isArray(value)
      ? JSON.stringify(value.map((item) => JSON.stringify(item)))
      : null,
};

export const registerJson = (db: DatabaseSync) => {
  for (const [name, read] of Object.entries(GETTERS)) {
    db.function(name, { deterministic: true, varargs: true }, (json, ...path) =>
      read(jsonAt(json, path)),
    );
  }
};
