import { Predicate } from "effect";

import { cleanText } from "../lib/clean-text.ts";
import { MAX_GROUPED_EXCEPTIONS, MAX_GROUPED_FRAMES } from "./fingerprint.ts";
import { inOneForm, inOneOrder } from "./frame-order.ts";
import { isLibrarySource } from "./library-frame.ts";
import { isWebJs } from "./sent-frame.ts";
import type { SymbolIndex } from "./symbol-index.ts";
import { resolvePosition } from "./symbol-index.ts";

export type ChunkLookup = (chunkId: string) => SymbolIndex | string | undefined;

type Json = Readonly<Record<string, unknown>>;

const chunkIdOf = (frame: Json): string | undefined => {
  const id = frame["chunk_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
};

const framesOf = (exception: unknown): readonly unknown[] => {
  if (!Predicate.isObject(exception)) {
    return [];
  }
  const { stacktrace } = exception;
  if (!Predicate.isObject(stacktrace)) {
    return [];
  }
  const { frames } = stacktrace;
  return Array.isArray(frames) ? frames : [];
};

const exceptionList = (properties: Json): readonly unknown[] => {
  const list = properties["$exception_list"];
  return Array.isArray(list) ? list : [];
};

const chunkIdsWhere = (
  properties: Json,
  keep: (frame: Json) => boolean,
): string[] => [
  ...new Set(
    exceptionList(properties)
      .slice(0, MAX_GROUPED_EXCEPTIONS)
      .flatMap((exception) => framesOf(exception).slice(-MAX_GROUPED_FRAMES))
      .toReversed()
      .flatMap((frame) => {
        const id =
          Predicate.isObject(frame) && keep(frame)
            ? chunkIdOf(frame)
            : undefined;
        return id === undefined ? [] : [id];
      }),
  ),
];

export const chunkIdsOf = (properties: Json): string[] =>
  chunkIdsWhere(inOneForm(properties), () => true);

export const resolvedChunkIdsOf = (properties: Json): string[] =>
  chunkIdsWhere(properties, (frame) => frame["resolved"] === true);

const SHORT_CHUNK_ID = 64;
export const shortChunkId = (chunkId: string): string => {
  let prefix = "";
  let points = 0;
  for (const point of chunkId) {
    if (points < SHORT_CHUNK_ID) {
      prefix += point;
    }
    points += 1;
  }
  return points <= SHORT_CHUNK_ID
    ? chunkId
    : `${prefix}… (${points} characters)`;
};

const failed = (frame: Json, reason: string): Json => ({
  ...frame,
  resolved: false,
  resolve_failure: reason,
});

const resolveFrame = (frame: Json, lookup: ChunkLookup): Json => {
  const chunkId = chunkIdOf(frame);
  const { lineno, colno } = frame;
  if (
    frame["resolved"] === true ||
    typeof frame["resolve_failure"] === "string" ||
    chunkId === undefined ||
    typeof lineno !== "number" ||
    typeof colno !== "number"
  ) {
    return frame;
  }
  const index = lookup(chunkId);
  if (index === undefined) {
    return frame;
  }
  if (typeof index === "string") {
    return failed(frame, index);
  }
  const position = resolvePosition(
    index,
    Math.max(lineno, 1),
    Math.max(colno, 1),
    isWebJs(frame),
  );
  if (position === undefined) {
    return failed(
      frame,
      `No source map position for ${lineno}:${colno} in chunk ${shortChunkId(chunkId)}`,
    );
  }
  const source = cleanText(position.source);
  return {
    ...frame,
    resolved: true,
    source,
    line: position.line,
    column: position.column,
    ...(position.name === undefined
      ? {}
      : { resolved_name: cleanText(position.name) }),
    ...(position.anonymous ? { resolved_anonymous: true } : {}),
    ...(index.scoped ? {} : { resolved_unnamed: true }),
    in_app:
      frame["in_app"] !== false &&
      !position.ignored &&
      !isLibrarySource(frame, source),
  };
};

const resolveException = (exception: unknown, lookup: ChunkLookup): unknown => {
  if (
    !Predicate.isObject(exception) ||
    !Predicate.isObject(exception["stacktrace"])
  ) {
    return exception;
  }
  const frames = framesOf(exception);
  return {
    ...exception,
    stacktrace: {
      ...exception["stacktrace"],
      frames: frames.map((frame, index) =>
        index >= frames.length - MAX_GROUPED_FRAMES && Predicate.isObject(frame)
          ? resolveFrame(frame, lookup)
          : frame,
      ),
    },
  };
};

export const symbolicate = (properties: Json, lookup: ChunkLookup): Json => {
  if (chunkIdsOf(properties).length === 0) {
    return properties;
  }
  const sent = inOneForm(properties);
  return inOneOrder({
    ...sent,
    $exception_list: exceptionList(sent).map((exception, index) =>
      index < MAX_GROUPED_EXCEPTIONS
        ? resolveException(exception, lookup)
        : exception,
    ),
  });
};
