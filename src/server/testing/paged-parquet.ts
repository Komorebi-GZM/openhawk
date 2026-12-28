import { zstdCompressSync } from "node:zlib";

import type { ColumnChunk, OffsetIndex, PageHeader } from "hyparquet";
import { ByteWriter, schemaFromColumnData } from "hyparquet-writer";
import { writePageHeader } from "hyparquet-writer/src/datapage.js";
import { writeRleBitPackedHybrid } from "hyparquet-writer/src/encoding.js";
import { writeIndexes } from "hyparquet-writer/src/indexes.js";
import { writeMetadata } from "hyparquet-writer/src/metadata.js";
import { writePlain } from "hyparquet-writer/src/plain.js";
import { unconvert } from "hyparquet-writer/src/unconvert.js";

import type { FoldFile } from "./fold-lake.ts";

export type PageLocation = OffsetIndex["page_locations"][number];

interface PagedColumn {
  readonly name: string;
  readonly data: readonly unknown[];
  readonly nullable: boolean;
}

interface Paging {
  readonly pageRows: number;
  readonly keyedRows: number;
  readonly index?: (
    name: string,
    locations: readonly PageLocation[],
  ) => readonly PageLocation[];
  readonly shortColumn?: string;
}

const MAGIC = 0x31_52_41_50;
const KEY_BITS = 16;

const prefixed = (into: ByteWriter, levels: readonly number[]) => {
  const packed = new ByteWriter();
  writeRleBitPackedHybrid(packed, [...levels], 1);
  into.appendUint32(packed.offset);
  into.appendBytes(packed.getBytes());
};

const appendPage = (
  writer: ByteWriter,
  body: ByteWriter,
  header: Pick<
    PageHeader,
    "type" | "data_page_header" | "dictionary_page_header"
  >,
) => {
  const start = writer.offset;
  const packed = new Uint8Array(zstdCompressSync(body.getBytes()));
  writePageHeader(writer, {
    ...header,
    uncompressed_page_size: body.offset,
    compressed_page_size: packed.length,
  });
  const raw = writer.offset - start + body.offset;
  writer.appendBytes(packed);
  return { size: writer.offset - start, raw };
};

export const pagedParquet = (
  rows: number,
  columns: readonly PagedColumn[],
  { pageRows, keyedRows, index, shortColumn }: Paging,
): FoldFile => {
  const writer = new ByteWriter();
  writer.appendUint32(MAGIC);
  const schema = schemaFromColumnData({
    columnData: columns.map((column) => ({
      ...column,
      data: [...column.data],
    })),
  });
  let total = 0;
  const indexes = columns.map((column, position) => {
    const element = schema[position + 1];
    const type = element?.type;
    if (!element || !type) {
      throw new Error(`No type for ${column.name}`);
    }
    const start = writer.offset;
    const values = column.data;
    const keyed = type === "BYTE_ARRAY" ? keyedRows : 0;
    const words = [
      ...new Set(values.slice(0, keyed).filter((value) => value !== null)),
    ];
    let raw = 0;
    const plain = (body: ByteWriter, items: unknown[]) => {
      writePlain(body, unconvert(element, items), type, element.type_length);
    };
    if (keyed > 0) {
      const body = new ByteWriter();
      plain(body, words);
      raw += appendPage(writer, body, {
        type: "DICTIONARY_PAGE",
        dictionary_page_header: { num_values: words.length, encoding: "PLAIN" },
      }).raw;
    }
    const firstData = writer.offset;
    const locations: PageLocation[] = [];
    for (let row = 0; row < rows;) {
      const end = Math.min(rows, row < keyed ? keyed : row + pageRows);
      const page = values.slice(row, end);
      const found = page.filter((value) => value !== null);
      const body = new ByteWriter();
      if (element.repetition_type === "OPTIONAL") {
        prefixed(
          body,
          page.map((value) => (value === null ? 0 : 1)),
        );
      }
      if (row < keyed) {
        body.appendUint8(KEY_BITS);
        writeRleBitPackedHybrid(
          body,
          found.map((value) => words.indexOf(value)),
          KEY_BITS,
        );
      } else {
        const lost = end === rows && column.name === shortColumn ? 1 : 0;
        plain(body, found.slice(0, found.length - lost));
      }
      const offset = BigInt(writer.offset);
      const written = appendPage(writer, body, {
        type: "DATA_PAGE",
        data_page_header: {
          num_values: page.length,
          encoding: row < keyed ? "RLE_DICTIONARY" : "PLAIN",
          definition_level_encoding: "RLE",
          repetition_level_encoding: "RLE",
        },
      });
      raw += written.raw;
      locations.push({
        offset,
        compressed_page_size: written.size,
        first_row_index: BigInt(row),
      });
      row = end;
    }
    total += raw;
    const chunk: ColumnChunk = {
      file_offset: BigInt(start),
      meta_data: {
        type,
        encodings: ["PLAIN", "RLE", "RLE_DICTIONARY"],
        path_in_schema: [column.name],
        codec: "ZSTD",
        num_values: BigInt(rows),
        total_uncompressed_size: BigInt(raw),
        total_compressed_size: BigInt(writer.offset - start),
        data_page_offset: BigInt(firstData),
        ...(keyed > 0 && { dictionary_page_offset: BigInt(start) }),
        encoding_stats: [
          { page_type: "DATA_PAGE", encoding: "PLAIN", count: 1 },
        ],
      },
    };
    const listed = index?.(column.name, locations) ?? locations;
    return { chunk, offsetIndex: { page_locations: [...listed] } };
  });
  writeIndexes(writer, indexes);
  writeMetadata(writer, {
    version: 1,
    schema,
    num_rows: BigInt(rows),
    row_groups: [
      {
        columns: indexes.map(({ chunk }) => chunk),
        total_byte_size: BigInt(total),
        num_rows: BigInt(rows),
      },
    ],
    metadata_length: 0,
  });
  writer.appendUint32(MAGIC);
  return { rows, data: writer.getBuffer() };
};
