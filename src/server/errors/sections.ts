import { TraceMap } from "@jridgewell/trace-mapping";
import { Option, Predicate, Schema } from "effect";

import type { Mappings } from "./mappings.ts";
import {
  checkMappingCount,
  checkTextLength,
  decodeMappings,
  fieldOf,
  MappingsError,
  NAME,
  SOURCE,
} from "./mappings.ts";

const COLUMN = 0;
const FIELDS = 5;

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Section = Schema.Struct({
  offset: Schema.Struct({ line: Offset, column: Offset }),
  map: Schema.Unknown,
});
type Offset = (typeof Section.Type)["offset"];
const decodeSections = Schema.decodeUnknownOption(Schema.Array(Section));

const listOf = <Item extends Schema.Top>(item: Item) =>
  Schema.optionalKey(Schema.NullOr(Schema.Array(item)));
const InnerMap = Schema.Struct({
  mappings: Schema.String,
  sources: Schema.Array(Schema.NullOr(Schema.String)),
  sourceRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  names: listOf(Schema.String),
  ignoreList: listOf(Schema.Int),
  x_google_ignoreList: listOf(Schema.Int),
});
type InnerMap = typeof InnerMap.Type;
const decodeMap = Schema.decodeUnknownOption(InnerMap);

interface Part {
  readonly offset: Offset;
  readonly end: Offset;
  readonly map: InnerMap;
}

const refuse = (message: string): never => {
  throw new MappingsError({ message });
};

const compare = (left: Offset, right: Offset): number =>
  left.line === right.line
    ? left.column - right.column
    : left.line - right.line;

const START: Offset = { line: 0, column: 0 };
const NO_END: Offset = { line: Infinity, column: 0 };

const within = (outer: Offset, { line, column }: Offset): Offset => ({
  line: outer.line + line,
  column: line === 0 ? outer.column + column : column,
});

const lengthOf = (text: unknown): number =>
  typeof text === "string" ? text.length : JSON.stringify(text).length;

export const pathsLength = (map: unknown): number => {
  if (!Predicate.hasProperty(map, "sources") || !Array.isArray(map.sources)) {
    return 0;
  }
  const root = Predicate.hasProperty(map, "sourceRoot")
    ? lengthOf(map.sourceRoot) + 1
    : 0;
  let length = root * map.sources.length;
  for (const source of map.sources) {
    length += lengthOf(source);
  }
  return length;
};

export const sectionsOf = (map: unknown): unknown =>
  Predicate.hasProperty(map, "sections") && map.sections !== null
    ? map.sections
    : undefined;

const invalid = () => refuse("The source map's sections aren't valid");

const partsOf = (value: unknown, start: Offset, end: Offset): Part[] => {
  const sections = Option.getOrElse(decodeSections(value), invalid).toSorted(
    (left, right) => compare(left.offset, right.offset),
  );
  return sections.flatMap(({ offset: inner, map }, at): Part[] => {
    const offset = within(start, inner);
    const next = sections[at + 1];
    const until = next === undefined ? end : within(start, next.offset);
    const last = compare(until, end) < 0 ? until : end;
    const nested = sectionsOf(map);
    return nested === undefined
      ? [
          {
            offset,
            end: last,
            map: Option.getOrElse(decodeMap(map), invalid),
          },
        ]
      : partsOf(nested, offset, last);
  });
};

const BASE64 = new TextEncoder().encode(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
);
const COMMA = 0x2c;
const SEMICOLON = 0x3b;
const DIGIT = 32;

class MappingsWriter {
  private bytes = new Uint8Array(64 * 1024);
  private length = 0;
  private line = 0;
  private count = 1;
  private lineIsEmpty = true;
  private isMapped = false;
  private end: number | undefined;
  private readonly last = [0, 0, 0, 0, 0];

  public segment(
    line: number,
    mappings: Mappings,
    segment: number,
    shift: readonly number[],
  ): void {
    const column =
      (fieldOf(mappings, segment, COLUMN) ?? 0) + (shift[COLUMN] ?? 0);
    if (line !== this.line || column !== this.end) {
      this.closeSection();
    }
    this.end = undefined;
    this.startSegment(line);
    for (let field = COLUMN; field < FIELDS; field += 1) {
      const own = fieldOf(mappings, segment, field);
      if (own === undefined) {
        break;
      }
      this.value(field, own + (shift[field] ?? 0));
    }
    this.isMapped = fieldOf(mappings, segment, SOURCE) !== undefined;
  }

  public endSection({ line, column }: Offset): void {
    if (line === this.line && this.isMapped) {
      this.end ??= column;
    }
  }

  public text(): string {
    this.closeSection();
    return new TextDecoder().decode(this.bytes.subarray(0, this.length));
  }

  private closeSection(): void {
    if (this.end !== undefined) {
      this.startSegment(this.line);
      this.value(COLUMN, this.end);
      this.end = undefined;
      this.isMapped = false;
    }
  }

  private startSegment(line: number): void {
    this.count +=
      line - this.line + (line === this.line && !this.lineIsEmpty ? 1 : 0);
    checkMappingCount(this.count);
    while (this.line < line) {
      this.push(SEMICOLON);
      this.line += 1;
      this.lineIsEmpty = true;
      this.last[COLUMN] = 0;
    }
    if (!this.lineIsEmpty) {
      this.push(COMMA);
    }
    this.lineIsEmpty = false;
  }

  private value(field: number, value: number): void {
    this.vlq(value - (this.last[field] ?? 0));
    this.last[field] = value;
  }

  private vlq(value: number): void {
    let rest = Math.abs(value) * 2 + (value < 0 ? 1 : 0);
    do {
      const digit = rest % DIGIT;
      rest = Math.floor(rest / DIGIT);
      this.push(BASE64[rest > 0 ? digit + DIGIT : digit] ?? 0);
    } while (rest > 0);
  }

  private push(byte: number): void {
    if (this.length === this.bytes.length) {
      const larger = new Uint8Array(this.bytes.length * 2);
      larger.set(this.bytes);
      this.bytes = larger;
    }
    this.bytes[this.length] = byte;
    this.length += 1;
  }
}

const checkIndexes = (
  mappings: Mappings,
  field: number,
  { length }: readonly unknown[],
  what: string,
) => {
  for (
    let segment = 0;
    segment * FIELDS < mappings.segments.length;
    segment += 1
  ) {
    const index = fieldOf(mappings, segment, field);
    if (index !== undefined && (index < 0 || index >= length)) {
      refuse(
        `A source map section uses ${what} ${index}, but it has ${length}`,
      );
    }
  }
};

const resolvedSourcesOf = (map: InnerMap): (string | null)[] =>
  new TraceMap({
    version: 3,
    sources: [...map.sources],
    names: [],
    mappings: "",
    ...(typeof map.sourceRoot === "string"
      ? { sourceRoot: map.sourceRoot }
      : {}),
  }).resolvedSources;

export const flattenSections = (value: unknown) => {
  const writer = new MappingsWriter();
  const sources: (string | null)[] = [];
  const names: string[] = [];
  const ignoreList: number[] = [];
  let length = 0;
  for (const { offset, end, map } of partsOf(value, START, NO_END)) {
    const mappings = decodeMappings(map.mappings);
    checkIndexes(mappings, SOURCE, map.sources, "source");
    checkIndexes(mappings, NAME, map.names ?? [], "name");
    const lines = mappings.lineStarts.length - 1;
    const shift = [0, 0, 0, 0, 0];
    shift[SOURCE] = sources.length;
    shift[NAME] = names.length;
    for (let row = 0; row < lines; row += 1) {
      const line = offset.line + row;
      const start = row === 0 ? offset.column : 0;
      shift[COLUMN] = start;
      const until = mappings.lineStarts[row + 1] ?? 0;
      let segment = mappings.lineStarts[row] ?? 0;
      while (segment < until) {
        const column = (fieldOf(mappings, segment, COLUMN) ?? 0) + start;
        if (line > end.line || (line === end.line && column >= end.column)) {
          break;
        }
        writer.segment(line, mappings, segment, shift);
        segment += 1;
      }
    }
    writer.endSection(end);
    for (const ignored of map.ignoreList ?? map.x_google_ignoreList ?? []) {
      if (ignored >= 0 && ignored < map.sources.length) {
        ignoreList.push(ignored + sources.length);
      }
    }
    length += pathsLength(map);
    checkTextLength(length);
    for (const source of resolvedSourcesOf(map)) {
      sources.push(source);
    }
    for (const name of map.names ?? []) {
      names.push(name);
    }
  }
  return {
    version: 3 as const,
    sources,
    names,
    ignoreList,
    mappings: writer.text(),
  };
};
