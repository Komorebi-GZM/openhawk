import { AnyMap, encodedMappings } from "@jridgewell/trace-mapping";
import { Option, Schema } from "effect";

import type { Mappings } from "./mappings.ts";
import {
  byteLengthOf,
  checkTextLength,
  decodeMappings,
  fieldOf,
  NAME,
  ORIGINAL_COLUMN,
  ORIGINAL_LINE,
  segmentAt,
  SOURCE,
} from "./mappings.ts";
import { originalName } from "./original-name.ts";
import type { MapNames, Position, Scope } from "./scopes.ts";
import { extractScopes, SCOPE_NAME, SCOPE_STRIDE } from "./scopes.ts";
import { lastWhere } from "./search.ts";
import { flattenSections, pathsLength, sectionsOf } from "./sections.ts";
import type { SourceAndMap } from "./symbol-data.ts";

const StoredIndex = Schema.Struct({
  version: Schema.Literal(2),
  sources: Schema.Array(Schema.NullOr(Schema.String)),
  names: Schema.Array(Schema.String),
  mappings: Schema.String,
  ignoreList: Schema.Array(Schema.Int),
  scoped: Schema.Boolean,
  dart2js: Schema.Boolean,
  scopes: Schema.Array(Schema.Int),
  scopeNames: Schema.Array(Schema.String),
});
export type StoredIndex = typeof StoredIndex.Type;

const decodeStored = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredIndex),
);

export interface SymbolIndex {
  readonly sources: readonly (string | null)[];
  readonly ignored: ReadonlySet<number>;
  readonly mappings: Mappings;
  readonly scoped: boolean;
  readonly dart2js: boolean;
  readonly scopes: Int32Array;
  readonly parents: Int32Array;
  readonly scopeNames: readonly string[];
  readonly names: readonly string[];
  readonly size: number;
}

interface ResolvedPosition {
  readonly source: string;
  readonly line: number;
  readonly column: number;
  readonly name: string | undefined;
  readonly anonymous: true | undefined;
  readonly ignored: boolean;
}

const GENERATED_COLUMN = 0;
const UTF16_BYTES = 2;

// closingName is adapted from https://github.com/getsentry/symbolic/blob/13.9.0/symbolic-sourcemapcache/src/writer.rs (MIT), rewritten in TypeScript
const closingName =
  (mappings: Mappings, names: readonly string[]): MapNames["closing"] =>
  (last, end) => {
    const segment = segmentAt(mappings, last.line, last.column);
    return segment === undefined ||
      fieldOf(mappings, segment, GENERATED_COLUMN) !== last.column ||
      segmentAt(mappings, end.line, end.column) === segment
      ? undefined
      : names[fieldOf(mappings, segment, NAME) ?? -1];
  };

const flatMap = (sourceMap: string) => {
  const stripped: unknown = JSON.parse(sourceMap, (key, value: unknown) =>
    key === "sourcesContent" || (key === "sections" && value === null)
      ? undefined
      : value,
  );
  const sections = sectionsOf(stripped);
  if (sections !== undefined) {
    return flattenSections(sections);
  }
  checkTextLength(pathsLength(stripped));
  return JSON.stringify(stripped);
};

const UNNAMED_SCOPE = -1;

const flattenScopes = (scopes: readonly Scope[]) => {
  const names = new Map<string, number>();
  const flat: number[] = [];
  const indexOf = (name: string | undefined): number => {
    if (name === undefined) {
      return UNNAMED_SCOPE;
    }
    let index = names.get(name);
    if (index === undefined) {
      index = names.size;
      names.set(name, index);
    }
    return index;
  };
  for (const scope of scopes) {
    flat.push(
      scope.start.line,
      scope.start.column,
      scope.end.line,
      scope.end.column,
      indexOf(scope.name),
    );
  }
  return { scopes: flat, scopeNames: [...names.keys()] };
};

export const buildIndex = (symbols: SourceAndMap): StoredIndex => {
  const map = new AnyMap(flatMap(symbols.sourceMap));
  const mappings = encodedMappings(map);
  const decoded = decodeMappings(mappings);
  const { minifiedSource } = symbols;
  const scopes =
    minifiedSource === undefined
      ? undefined
      : extractScopes(minifiedSource, {
          original: originalName(decoded, map.names),
          closing: closingName(decoded, map.names),
        });
  return {
    version: 2,
    sources: map.resolvedSources,
    names: map.names,
    mappings,
    ignoreList: map.ignoreList ?? [],
    scoped: scopes !== undefined,
    dart2js: symbols.sourceMap.includes('"x_org_dartlang_dart2js"'),
    ...flattenScopes(scopes ?? []),
  };
};

const stringBytes = (strings: readonly (string | null)[]): number => {
  let total = 0;
  for (const text of strings) {
    total += (text?.length ?? 0) * UTF16_BYTES;
  }
  return total;
};

const startsAtOrBefore = (
  scopes: Int32Array,
  scope: number,
  position: Position,
): boolean => {
  const line = scopes[scope * SCOPE_STRIDE] ?? 0;
  const column = scopes[scope * SCOPE_STRIDE + 1] ?? 0;
  return (
    line < position.line ||
    (line === position.line && column <= position.column)
  );
};

const endsAfter = (
  scopes: Int32Array,
  scope: number,
  position: Position,
): boolean => {
  const line = scopes[scope * SCOPE_STRIDE + 2] ?? 0;
  const column = scopes[scope * SCOPE_STRIDE + 3] ?? 0;
  return (
    line > position.line || (line === position.line && column > position.column)
  );
};

const enclosing = (
  { scopes, parents }: Pick<SymbolIndex, "scopes" | "parents">,
  from: number,
  position: Position,
): number => {
  let scope = from;
  while (scope >= 0 && !endsAfter(scopes, scope, position)) {
    scope = parents[scope] ?? -1;
  }
  return scope;
};

const parentsOf = (scopes: Int32Array): Int32Array => {
  const parents = new Int32Array(scopes.length / SCOPE_STRIDE);
  for (let scope = 0; scope < parents.length; scope += 1) {
    parents[scope] = enclosing({ scopes, parents }, scope - 1, {
      line: scopes[scope * SCOPE_STRIDE] ?? 0,
      column: scopes[scope * SCOPE_STRIDE + 1] ?? 0,
    });
  }
  return parents;
};

const DART_ASYNC = "$async$";

const SLOT_BYTES = 8;
const SET_ENTRY_BYTES = 32;

export const loadIndex = (stored: StoredIndex): SymbolIndex => {
  const mappings = decodeMappings(stored.mappings);
  const scopes = Int32Array.from(stored.scopes);
  const parents = parentsOf(scopes);
  const ignored = new Set(
    stored.ignoreList.filter(
      (source) => source >= 0 && source < stored.sources.length,
    ),
  );
  const names = stored.scopeNames.some((name) => name.startsWith(DART_ASYNC))
    ? stored.names
    : [];
  return {
    sources: stored.sources,
    ignored,
    mappings,
    scoped: stored.scoped,
    dart2js: stored.dart2js,
    scopes,
    parents,
    scopeNames: stored.scopeNames,
    names,
    size:
      byteLengthOf(mappings) +
      scopes.byteLength +
      parents.byteLength +
      stringBytes(stored.sources) +
      stringBytes(stored.scopeNames) +
      stringBytes(names) +
      (stored.sources.length + stored.scopeNames.length + names.length) *
        SLOT_BYTES +
      ignored.size * SET_ENTRY_BYTES,
  };
};

export const parseIndex = (text: string): Option.Option<SymbolIndex> =>
  Option.map(decodeStored(text), loadIndex);

const scopeAt = (index: SymbolIndex, position: Position): number => {
  const found =
    lastWhere(0, index.scopes.length / SCOPE_STRIDE - 1, (scope) =>
      startsAtOrBefore(index.scopes, scope, position),
    ) ?? -1;
  return enclosing(index, found, position);
};

const segmentScope = (
  index: SymbolIndex,
  line: number,
  segment: number,
): number =>
  scopeAt(index, {
    line,
    column: fieldOf(index.mappings, segment, GENERATED_COLUMN) ?? 0,
  });

const nameIndexOf = (index: SymbolIndex, scope: number): number | undefined =>
  index.scopes[scope * SCOPE_STRIDE + SCOPE_NAME];

const lastSegment = (
  { mappings }: SymbolIndex,
  line: number,
): number | undefined => {
  const last = segmentAt(mappings, line, Infinity);
  return last === undefined
    ? undefined
    : segmentAt(mappings, line, fieldOf(mappings, last, GENERATED_COLUMN) ?? 0);
};

const DART2JS_LINES_BACK = 5;

const placeBefore = (index: SymbolIndex, line: number) => {
  const isMapped = (segment: number) =>
    fieldOf(index.mappings, segment, SOURCE) !== undefined;
  const own = lastSegment(index, line);
  const first = Math.max(line - DART2JS_LINES_BACK, 0);
  let before = line - 1;
  while (before > first && lastSegment(index, before) === undefined) {
    before -= 1;
  }
  const segment = lastSegment(index, before);
  return segment !== undefined &&
    isMapped(segment) &&
    (own === undefined ||
      !isMapped(own) ||
      nameIndexOf(index, segmentScope(index, line, own)) ===
        nameIndexOf(index, segmentScope(index, before, segment)))
    ? { line: before, segment }
    : undefined;
};

const placeAt = (
  index: SymbolIndex,
  { line, column }: Position,
  isWeb: boolean,
) => {
  const segment = segmentAt(index.mappings, line, column);
  if (segment !== undefined) {
    return { line, segment };
  }
  return isWeb && index.dart2js ? placeBefore(index, line) : undefined;
};

export const resolvePosition = (
  index: SymbolIndex,
  line: number,
  column: number,
  isWeb = true,
): ResolvedPosition | undefined => {
  if (line < 1 || column < 1) {
    return undefined;
  }
  const place = placeAt(index, { line: line - 1, column: column - 1 }, isWeb);
  const segment = place?.segment;
  const sourceIndex =
    segment === undefined
      ? undefined
      : fieldOf(index.mappings, segment, SOURCE);
  const source =
    sourceIndex === undefined ? undefined : index.sources[sourceIndex];
  if (
    place === undefined ||
    segment === undefined ||
    sourceIndex === undefined ||
    source === null ||
    source === undefined
  ) {
    return undefined;
  }
  const scope = segmentScope(index, place.line, segment);
  const scopeName = index.scopeNames[nameIndexOf(index, scope) ?? -1];
  const name =
    isWeb && scopeName?.startsWith(DART_ASYNC) === true
      ? (index.names[fieldOf(index.mappings, segment, NAME) ?? -1] ?? scopeName)
      : scopeName;
  return {
    source,
    line: (fieldOf(index.mappings, segment, ORIGINAL_LINE) ?? 0) + 1,
    column: (fieldOf(index.mappings, segment, ORIGINAL_COLUMN) ?? 0) + 1,
    name,
    anonymous: scope >= 0 && name === undefined ? true : undefined,
    ignored: index.ignored.has(sourceIndex),
  };
};
