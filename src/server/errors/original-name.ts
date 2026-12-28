// Modified from https://github.com/getsentry/js-source-scopes/blob/0.7.3/src/name_resolver.rs
import type { Mappings } from "./mappings.ts";
import {
  fieldOf,
  NAME,
  ORIGINAL_COLUMN,
  ORIGINAL_LINE,
  segmentAt,
  SOURCE,
} from "./mappings.ts";
import type { MapNames, Position } from "./scopes.ts";

const GENERATED_COLUMN = 0;
const NONE = -1;

const columnOf = (mappings: Mappings, segment: number): number =>
  fieldOf(mappings, segment, GENERATED_COLUMN) ?? 0;

const samePlace = (mappings: Mappings, left: number, right: number): boolean =>
  fieldOf(mappings, left, ORIGINAL_COLUMN) ===
    fieldOf(mappings, right, ORIGINAL_COLUMN) &&
  fieldOf(mappings, left, ORIGINAL_LINE) ===
    fieldOf(mappings, right, ORIGINAL_LINE) &&
  fieldOf(mappings, left, SOURCE) === fieldOf(mappings, right, SOURCE);

const nameIndexes = (mappings: Mappings): Int32Array => {
  const { lineStarts } = mappings;
  const indexes = new Int32Array(lineStarts.at(-1) ?? 0).fill(NONE);
  for (let line = 0; line < lineStarts.length - 1; line += 1) {
    const from = lineStarts[line] ?? 0;
    const to = lineStarts[line + 1] ?? 0;
    let column = NONE;
    let first = NONE;
    let before = NONE;
    for (let segment = from; segment < to; segment += 1) {
      const next = columnOf(mappings, segment);
      if (next !== column) {
        before = next === column + 1 ? first : segment - 1;
        column = next;
        first = segment;
      }
      indexes[segment] =
        fieldOf(mappings, segment, NAME) ??
        (before !== NONE && samePlace(mappings, before, segment)
          ? fieldOf(mappings, before, NAME)
          : undefined) ??
        NONE;
    }
  }
  return indexes;
};

export const originalName = (
  mappings: Mappings,
  names: readonly string[],
): MapNames["original"] => {
  const indexes = nameIndexes(mappings);
  const nameAt = ({ line, column }: Position): string | undefined => {
    const segment = segmentAt(mappings, line, column);
    return segment === undefined || columnOf(mappings, segment) < column - 1
      ? undefined
      : names[indexes[segment] ?? NONE];
  };
  return (start, end) => nameAt(start) ?? nameAt(end);
};
