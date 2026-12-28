import { Option, Schema } from "effect";

import { record } from "./values.ts";

export interface PersonOps {
  readonly set: Readonly<Record<string, unknown>>;
  readonly setOnce: Readonly<Record<string, unknown>>;
  readonly unset: readonly string[];
}

export const isAiEvent = (event: string): boolean => event.startsWith("$ai_");

const decodeKeys = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

const unsetKeys = (value: unknown): string[] => {
  const list = decodeKeys(value);
  const keys = Option.isSome(list) ? list.value : Object.keys(record(value));
  return keys.filter((key): key is string => typeof key === "string");
};

const EMPTY_OPS: PersonOps = { set: {}, setOnce: {}, unset: [] };

export const extractOps = (
  event: string,
  properties: Readonly<Record<string, unknown>>,
): PersonOps => {
  if (event === "$$heatmap" || isAiEvent(event)) {
    return EMPTY_OPS;
  }
  const set = record(properties["$set"]);
  const setOnce = Object.fromEntries(
    Object.entries(record(properties["$set_once"])).filter(
      ([key]) => !Object.hasOwn(set, key),
    ),
  );
  return { set, setOnce, unset: unsetKeys(properties["$unset"]) };
};
