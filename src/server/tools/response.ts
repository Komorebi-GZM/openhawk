import { isJsonRecord } from "../lib/json.ts";

type Path = readonly string[];

const pathsOf = (paths: readonly string[]): readonly Path[] =>
  paths.map((path) => path.split("."));

const nested = (paths: readonly Path[], key: string): readonly Path[] =>
  paths.flatMap(([head, ...rest]) =>
    (head === key || head === "*") && rest.length > 0 ? [rest] : [],
  );

const names = (paths: readonly Path[], key: string): boolean =>
  paths.some(([head, ...rest]) => head === key && rest.length === 0);

const omit = (value: unknown, paths: readonly Path[]): unknown => {
  if (paths.length === 0) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => omit(item, nested(paths, "*")));
  }
  return isJsonRecord(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !names(paths, key))
          .map(([key, item]) => [key, omit(item, nested(paths, key))]),
      )
    : value;
};

const pick = (value: unknown, paths: readonly Path[]): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => pick(item, nested(paths, "*")));
  }
  return isJsonRecord(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([key, item]) => {
          const below = nested(paths, key);
          if (names(paths, key)) {
            return [[key, item]];
          }
          return below.length === 0 ? [] : [[key, pick(item, below)]];
        }),
      )
    : value;
};

const record = (value: unknown): Record<string, unknown> =>
  isJsonRecord(value) ? { ...value } : {};

export const without = (value: object, paths: readonly string[]) =>
  record(omit(value, pathsOf(paths)));

export const only = (value: object, paths: readonly string[]) =>
  record(pick(value, pathsOf(paths)));

const dropNulls = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => dropNulls(item));
  }
  return isJsonRecord(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== null)
          .map(([key, item]) => [key, dropNulls(item)]),
      )
    : value;
};

export const withoutNulls = (value: object) => record(dropNulls(value));
