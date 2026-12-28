import { Option, Schema } from "effect";

import { parseIndex } from "../errors/symbol-index.ts";
import type { Loaded } from "./symbol-caches.ts";

const MAX_FAILURE_BYTES = 200;
const INVALID_MAP = "Invalid source map";

const Failure = Schema.Struct({
  version: Schema.Literal(1),
  failure: Schema.String,
});
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Failure),
);

const BOUND = "openhawk-symbol-index-for:";
export const bindIndexText = (hash: string, text: string): string =>
  `${BOUND}${JSON.stringify(hash)}\n${text}`;
export const unbind = (hash: string, text: string): Option.Option<string> => {
  const header = `${BOUND}${JSON.stringify(hash)}\n`;
  return text.startsWith(header)
    ? Option.some(text.slice(header.length))
    : Option.none();
};

export const fromStored = (
  text: Option.Option<string>,
): Option.Option<Loaded> =>
  Option.orElse(
    Option.flatMap(text, (stored) =>
      Option.map(decodeFailure(stored), ({ failure }) => failure),
    ),
    () => Option.flatMap(text, parseIndex),
  );

export const invalidMapMessage = (error: string): string => {
  if (error.length > MAX_FAILURE_BYTES) {
    return INVALID_MAP;
  }
  const message = `${INVALID_MAP}: ${error}`;
  return new TextEncoder().encode(message).length <= MAX_FAILURE_BYTES
    ? message
    : INVALID_MAP;
};
