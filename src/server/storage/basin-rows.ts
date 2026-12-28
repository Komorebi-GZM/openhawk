import { Effect } from "effect";
import type {
  AsyncBuffer,
  ColumnMetaData,
  FileMetaData,
  parquetReadObjects,
  RowGroup,
} from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { DEFAULT_PARSERS } from "hyparquet/src/convert.js";
import { decompressPage, readDataPage } from "hyparquet/src/datapage.js";
import { readRleBitPackedHybrid } from "hyparquet/src/encoding.js";
import { readOffsetIndex } from "hyparquet/src/indexes.js";
import { getSchemaPath } from "hyparquet/src/schema.js";

import type { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { refused } from "./basin-page.ts";
import { read } from "./basin-snapshots.ts";
import {
  bytesAt,
  decode,
  eachItem,
  pageAt,
  WINDOW_BYTES,
} from "./basin-text-page.ts";
import type { TextPage } from "./basin-text-page.ts";

interface Source {
  readonly file: AsyncBuffer;
  readonly footer: FileMetaData;
}
interface TextColumn {
  readonly name: string;
  readonly meta: ColumnMetaData;
  readonly pages: readonly PageSpan[];
}
interface PageSpan {
  readonly start: number;
  readonly end: number;
  readonly first: number;
  readonly rows: number;
}
interface Group {
  readonly rowGroup: RowGroup;
  readonly first: number;
  readonly end: number;
}
interface Range {
  readonly start: number;
  readonly end: number;
}
interface Budget {
  readonly spend: (bytes: number) => boolean;
  readonly over: () => boolean;
}

const budgetFor = (rows: number): Budget => {
  let left = WINDOW_BYTES;
  const over = () => left < 0 && rows > 1;
  return {
    over,
    spend: (bytes) => {
      left -= bytes;
      return !over();
    },
  };
};

const textOf = (bytes: Uint8Array): unknown =>
  DEFAULT_PARSERS.stringFromBytes(bytes);

const present = (levels: Uint8Array, { start, end }: Range) => {
  let count = 0;
  for (const level of levels.subarray(start, end)) {
    count += level;
  }
  return count;
};

const withNulls = (
  values: readonly unknown[],
  levels: Uint8Array,
  { start, end }: Range,
) => {
  if (levels.length === 0) {
    return values;
  }
  let next = 0;
  return Array.from(levels.subarray(start, end), (level) =>
    level === 0 ? null : values[next++],
  );
};

const plainText = (
  file: AsyncBuffer,
  page: TextPage,
  nullable: boolean,
  range: Range,
  budget: Budget,
) =>
  Effect.gen(function* () {
    const rows = page.header.data_page_header?.num_values ?? 0;
    const levels = new Uint8Array(nullable ? rows : 0);
    const first = nullable ? 1 : 0;
    const values: unknown[] = [];
    let from = first + range.start;
    let wanted = nullable ? Number.POSITIVE_INFINITY : range.end - range.start;
    yield* eachItem(file, page, {
      wants: (index, length) =>
        index < first || (index >= from && budget.spend(length)),
      take: (index, bytes) => {
        if (index >= first) {
          values.push(textOf(bytes));
          return;
        }
        const view = new DataView(bytes.buffer);
        readRleBitPackedHybrid({ view, offset: 0 }, 1, levels, bytes.length);
        from = first + present(levels, { start: 0, end: range.start });
        wanted = present(levels, range);
      },
      done: () => budget.over() || values.length === wanted,
    });
    return withNulls(values, levels, range);
  });

const dictionaryText = (
  { file, footer }: Source,
  page: TextPage,
  { meta }: TextColumn,
  range: Range,
  budget: Budget,
) =>
  Effect.gen(function* () {
    const { data_page_header: layout, uncompressed_page_size: size } =
      page.header;
    if (!layout) {
      return yield* Effect.fromResult(refused("Missing Basin page"));
    }
    const packed = new Uint8Array(yield* bytesAt(file, page.from, page.to));
    const { definitionLevels, dataPage } = yield* decode(() => {
      const schemaPath = getSchemaPath(footer.schema, meta.path_in_schema);
      return readDataPage(
        decompressPage(packed, size, meta.codec, compressors),
        layout,
        {
          ...meta,
          pathInSchema: meta.path_in_schema,
          element: schemaPath.at(-1)?.element ?? { name: "" },
          schemaPath,
          parsers: DEFAULT_PARSERS,
        },
      );
    });
    const levels = Uint8Array.from(definitionLevels);
    const nullable = levels.length > 0;
    const from = nullable
      ? present(levels, { start: 0, end: range.start })
      : range.start;
    const count = nullable ? present(levels, range) : range.end - range.start;
    const keys = Array.from(dataPage.slice(from, from + count), Number);
    const missing = new Set(keys);
    const words = new Map<number, unknown>();
    if (missing.size > 0) {
      const dictionary = yield* pageAt(
        file,
        Number(meta.dictionary_page_offset ?? meta.data_page_offset),
        Number(meta.data_page_offset),
      );
      yield* eachItem(file, dictionary, {
        wants: (index, length) => missing.has(index) && budget.spend(length),
        take: (index, bytes) => {
          words.set(index, textOf(bytes));
          missing.delete(index);
        },
        done: () => budget.over() || missing.size === 0,
      });
    }
    return withNulls(
      keys.map((key) => words.get(key)),
      levels,
      range,
    );
  });

const readText = (
  source: Source,
  text: TextColumn,
  range: Range,
  budget: Budget,
) =>
  Effect.gen(function* () {
    const { file, footer } = source;
    const nullable =
      getSchemaPath(footer.schema, text.meta.path_in_schema).at(-1)?.element
        .repetition_type !== "REQUIRED";
    const values: unknown[] = [];
    for (const { start, end, first, rows } of text.pages) {
      if (first >= range.end || budget.over()) {
        break;
      }
      if (first + rows <= range.start) {
        continue;
      }
      const page = yield* pageAt(file, start, end);
      const layout = page.header.data_page_header;
      if (layout?.num_values !== rows) {
        return yield* Effect.fromResult(refused("Mismatched Basin page"));
      }
      const part = {
        start: Math.max(range.start - first, 0),
        end: Math.min(range.end - first, rows),
      };
      const found =
        layout.encoding === "PLAIN"
          ? yield* plainText(file, page, nullable, part, budget)
          : yield* dictionaryText(source, page, text, part, budget);
      for (const value of found) {
        values.push(value);
      }
    }
    return values;
  });

const splittable = ({ type, codec, encoding_stats: stats }: ColumnMetaData) =>
  type === "BYTE_ARRAY" &&
  codec === "ZSTD" &&
  (stats?.every(
    ({ page_type: page, encoding }) =>
      page === "DICTIONARY_PAGE" ||
      (page === "DATA_PAGE" &&
        (encoding === "PLAIN" || encoding.endsWith("_DICTIONARY"))),
  ) ??
    false);

const pageSpans = (
  { page_locations: locations }: ReturnType<typeof readOffsetIndex>,
  meta: ColumnMetaData,
  rowCount: number,
) => {
  const dataStart = Number(meta.data_page_offset);
  const chunkStart = Number(meta.dictionary_page_offset ?? dataStart);
  const spans: PageSpan[] = [];
  let at = dataStart;
  let row = 0;
  for (const [index, location] of locations.entries()) {
    const start = Number(location.offset);
    const first = Number(location.first_row_index);
    const next = Number(locations[index + 1]?.first_row_index ?? rowCount);
    if (start !== at || first !== row || next <= first) {
      return null;
    }
    at = start + location.compressed_page_size;
    row = next;
    spans.push({ start, end: at, first, rows: next - first });
  }
  return at === chunkStart + Number(meta.total_compressed_size) ? spans : null;
};

const textColumns = (file: AsyncBuffer, rowGroup: RowGroup) =>
  Effect.gen(function* () {
    const texts: TextColumn[] = [];
    const share = WINDOW_BYTES / rowGroup.columns.length;
    for (const chunk of rowGroup.columns) {
      const { meta_data: meta, offset_index_length: length } = chunk;
      const name = meta?.path_in_schema[0];
      if (
        meta === undefined ||
        name === undefined ||
        length === undefined ||
        Number(meta.total_uncompressed_size) <= share ||
        !splittable(meta)
      ) {
        continue;
      }
      const start = Number(chunk.offset_index_offset);
      const index = yield* bytesAt(file, start, start + length);
      const pages = yield* decode(() =>
        pageSpans(
          readOffsetIndex({ view: new DataView(index), offset: 0 }),
          meta,
          Number(rowGroup.num_rows),
        ),
      );
      if (pages) {
        texts.push({ name, meta, pages });
      }
    }
    return texts;
  });

export const rowReader = (
  source: Source,
  readRows: typeof parquetReadObjects,
) => {
  const { file, footer } = source;
  const groups: Group[] = [];
  for (const rowGroup of footer.row_groups) {
    const first = groups.at(-1)?.end ?? 0;
    groups.push({ rowGroup, first, end: first + Number(rowGroup.num_rows) });
  }
  let open: { group: Group; texts: readonly TextColumn[] } | undefined;
  const readDirect = (
    rowStart: number,
    rowEnd: number,
    columns?: readonly string[],
  ) =>
    Effect.gen(function* () {
      const rows = yield* read(() =>
        readRows({
          file,
          metadata: footer,
          compressors,
          utf8: true,
          rowStart,
          rowEnd,
          ...(columns && { columns: [...columns] }),
        }),
      );
      return rows.length === rowEnd - rowStart
        ? rows
        : yield* Effect.fromResult(refused("Short Basin page"));
    });
  const readSplit = (
    { group, texts }: NonNullable<typeof open>,
    rowStart: number,
    rowEnd: number,
    columns?: readonly string[],
  ): Effect.Effect<Record<string, unknown>[], LakeTableError> =>
    Effect.gen(function* () {
      const size = rowEnd - rowStart;
      const budget = budgetFor(size);
      const range = {
        start: rowStart - group.first,
        end: rowEnd - group.first,
      };
      const found = new Map<string, readonly unknown[]>();
      const wanted = columns
        ? texts.filter(({ name }) => columns.includes(name))
        : texts;
      for (const text of wanted) {
        const values = yield* readText(source, text, range, budget);
        if (budget.over()) {
          const half = rowStart + Math.ceil(size / 2);
          return yield* readSplit({ group, texts }, rowStart, half, columns);
        }
        if (values.length !== size) {
          return yield* Effect.fromResult(refused("Short Basin page"));
        }
        found.set(text.name, values);
      }
      const names =
        columns ??
        group.rowGroup.columns.flatMap(
          ({ meta_data: meta }) => meta?.path_in_schema[0] ?? [],
        );
      const others = names.filter((name) => !found.has(name));
      const rows = yield* readDirect(rowStart, rowEnd, others);
      return rows.map((row, index) => {
        for (const [name, values] of found) {
          row[name] = values[index];
        }
        return row;
      });
    });
  return (rowStart: number, rowEnd: number, columns?: readonly string[]) =>
    Effect.gen(function* () {
      const touched = groups.filter(
        ({ first, end }) => first < rowEnd && end > rowStart,
      );
      let bytes = 0;
      for (const { rowGroup } of touched) {
        bytes += Number(rowGroup.total_byte_size);
      }
      const [group] = touched;
      if (!group || bytes <= WINDOW_BYTES) {
        return yield* readDirect(rowStart, rowEnd, columns);
      }
      if (open?.group !== group) {
        open = { group, texts: yield* textColumns(file, group.rowGroup) };
      }
      return yield* readSplit(
        open,
        rowStart,
        Math.min(rowEnd, group.end),
        columns,
      );
    });
};
