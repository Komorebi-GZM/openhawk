import { Data, Effect, Predicate } from "effect";
import { ByteWriter, ParquetWriter } from "hyparquet-writer";

import type { DataFile, TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError, tableError } from "../../cloud/lake/iceberg.ts";
import type { WrittenSlice } from "../../event-erasure/event-erasure.ts";
import type { ErasedRows } from "./erased-rows.ts";
import type { OpenFile } from "./event-file-rows.ts";
import { groupEndAfter, openFile } from "./event-file-rows.ts";
import type { FileRow } from "./event-file-stats.ts";
import { currentSchema, fileStats } from "./event-file-stats.ts";
import type { EventLake, FileUpload } from "./event-files.ts";

export interface SliceLimits {
  readonly rows: number;
  readonly bytes: number;
  readonly windowBytes: number;
}

export const SLICE_LIMITS: SliceLimits = {
  rows: 100_000,
  bytes: 100_000_000,
  windowBytes: 6_000_000,
};

const PART_BYTES = 8 * 1024 * 1024;
const FIRST_WINDOW = 512;
const SMALLEST_WINDOW = 16;
const LARGEST_WINDOW = 16_384;
const FIXED_ROW_BYTES = 300;
const LAST_UNIT = 0xff_ff;

class SliceMismatch extends Data.TaggedError("SliceMismatch")<{
  readonly path: string;
}> {
  public override readonly message =
    "A rewritten file doesn't hold the events it should";
}

const textOf = (value: unknown) => {
  if (Predicate.isString(value)) {
    return value;
  }
  if (Predicate.isBigInt(value) || Predicate.isNumber(value)) {
    return value.toString();
  }
  if (value === null || value === undefined) {
    return "\0";
  }
  return value instanceof Date
    ? value.getTime().toString()
    : JSON.stringify(value);
};

const mixed = (row: FileRow, names: readonly string[]) => {
  let low = 0x81_1c_9d_c5;
  let high = 0x97_47_b2_8c;
  const mix = (unit: number) => {
    low = Math.imul(low ^ unit, 0x01_00_01_93);
    high = Math.imul(high ^ unit, 0x5b_d1_e9_95);
  };
  for (const name of names) {
    const text = textOf(row[name]);
    for (let index = 0; index < text.length; index += 1) {
      mix(text.codePointAt(index) ?? 0);
    }
    mix(LAST_UNIT);
  }
  return (BigInt(low >>> 0) << 32n) | BigInt(high >>> 0);
};

const rowSum = (names: readonly string[]) => {
  let rows = 0;
  let sum = 0n;
  return {
    add: (row: FileRow) => {
      rows += 1;
      sum = BigInt.asUintN(64, sum + mixed(row, names));
    },
    text: () => `${rows}/${sum}`,
  };
};

const bytesOf = (row: FileRow) => {
  let bytes = FIXED_ROW_BYTES;
  for (const value of Object.values(row)) {
    bytes += typeof value === "string" ? value.length : 0;
  }
  return bytes;
};

const partWriter = (upload: FileUpload) => {
  const writer = new ByteWriter(PART_BYTES + 2 * 1024 * 1024);
  const send = (bytes: number) =>
    Effect.gen(function* () {
      const held = new Uint8Array(writer.buffer, 0, writer.index);
      yield* upload.part(held.slice(0, bytes));
      held.copyWithin(0, bytes);
      writer.index -= bytes;
    });
  const sendFull = Effect.gen(function* () {
    while (writer.index >= PART_BYTES) {
      yield* send(PART_BYTES);
    }
  });
  const finish = Effect.gen(function* () {
    yield* sendFull;
    if (writer.index > 0) {
      yield* send(writer.index);
    }
    yield* upload.complete;
  });
  return Object.assign(writer, {
    flush: () => Effect.runPromise(sendFull),
    finish: () => Effect.runPromise(finish),
  });
};

const written = (path: string, write: () => unknown) =>
  Effect.tryPromise({
    try: () => Promise.resolve(write()),
    catch: tableError(`couldn't write ${path}`),
  });

const checkSlice = (
  lake: EventLake,
  path: string,
  size: number,
  names: readonly string[],
  expected: string,
) =>
  Effect.gen(function* () {
    const file = yield* openFile(lake, path, size);
    const sum = rowSum(names);
    let to = 0;
    while (to < file.rows) {
      const rows = yield* file.rowsAt(to, groupEndAfter(file, to));
      for (const row of rows) {
        sum.add(row);
      }
      to += rows.length;
    }
    return yield* sum.text() === expected
      ? Effect.void
      : Effect.fail(new SliceMismatch({ path }));
  });

export const writeSlice = (
  lake: EventLake,
  table: TableMetadata,
  source: OpenFile,
  slice: {
    readonly from: number;
    readonly path: string;
    readonly rows: number;
    readonly erased: ErasedRows;
    readonly limits: SliceLimits;
  },
) =>
  Effect.gen(function* () {
    const { path, from, erased, limits } = slice;
    if (source.rows !== slice.rows) {
      return yield* new SliceMismatch({ path: source.path });
    }
    const schema = currentSchema(table);
    if (schema === undefined) {
      return yield* new LakeTableError({ message: "the table has no schema" });
    }
    const names = source.columns.map(({ name }) => name);
    const stats = fileStats(table, schema, source.columns);
    const upload = yield* lake.upload(path);
    const copied = yield* Effect.gen(function* () {
      const writer = partWriter(upload);
      const parquet = new ParquetWriter({
        writer,
        schema: source.metadata.schema,
        codec: "SNAPPY",
        ...(source.metadata.key_value_metadata === undefined
          ? {}
          : { kvMetadata: source.metadata.key_value_metadata }),
      });
      const sum = rowSum(names);
      const end = Math.min(source.rows, from + limits.rows);
      let to = from;
      let kept = 0;
      let read = 0;
      let window = FIRST_WINDOW;
      while (to < end && read < limits.bytes) {
        const live: FileRow[] = [];
        let bytes = 0;
        const rows = yield* source.rowsAt(
          to,
          Math.min(end, groupEndAfter(source, to), to + window),
        );
        to += rows.length;
        for (const row of rows) {
          bytes += bytesOf(row);
          if (erased.projectOf(row) === null) {
            live.push(row);
            sum.add(row);
          }
        }
        if (live.length > 0) {
          stats.add(live);
          yield* written(path, () =>
            parquet.write({
              columnData: source.columns.map(({ name }) => ({
                name,
                data: live.map((row) => row[name]),
              })),
              rowGroupSize: live.length,
            }),
          );
        }
        kept += live.length;
        read += bytes;
        window = Math.max(
          SMALLEST_WINDOW,
          Math.min(
            LARGEST_WINDOW,
            Math.floor(rows.length * Math.min(2, limits.windowBytes / bytes)),
          ),
        );
      }
      if (kept === 0) {
        yield* upload.abort;
        return { to, kept, size: 0, sum: sum.text() };
      }
      yield* written(path, () => parquet.finish());
      return { to, kept, size: writer.offset, sum: sum.text() };
    }).pipe(Effect.tapCause(() => upload.abort));
    if (copied.kept > 0) {
      yield* checkSlice(lake, path, copied.size, names, copied.sum);
    }
    const done: WrittenSlice = {
      to: copied.to,
      kept: copied.kept,
      size: copied.size,
      stats: stats.done(),
    };
    return done;
  });

export const dataFileOf = (
  source: DataFile,
  path: string,
  { kept, size, stats }: WrittenSlice,
): DataFile => ({
  content: 0,
  file_path: path,
  file_format: "parquet",
  partition: source.partition,
  record_count: BigInt(kept),
  file_size_in_bytes: BigInt(size),
  ...stats,
});
