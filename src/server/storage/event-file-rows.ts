import { Data, Effect } from "effect";
import type { AsyncBuffer, FileMetaData } from "hyparquet";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";

import { tableError } from "../../cloud/lake/iceberg.ts";
import type { ArrivedEvent } from "../../event-erasure/event-erasure.ts";
import { rowReader } from "./basin-rows.ts";
import type { ErasedRows } from "./erased-rows.ts";
import { ERASED_COLUMNS } from "./erased-rows.ts";
import type { EventLake } from "./event-files.ts";
import { oldestOfEach } from "./late-events.ts";

const CACHED_BYTES = 12_000_000;
const READ_AHEAD = { small: 128 * 1024, large: 1024 * 1024, from: 64 * 1024 };
const SCANNED_ROWS = 32_768;

class NestedColumns extends Data.TaggedError("NestedColumns")<{
  readonly path: string;
}> {
  public override readonly message = "A nested column can't be rewritten";
}

export interface OpenFile {
  readonly path: string;
  readonly buffer: AsyncBuffer;
  readonly metadata: FileMetaData;
  readonly columns: FileMetaData["schema"];
  readonly groupEnds: readonly number[];
  readonly rows: number;
  readonly rowsAt: ReturnType<typeof rowReader>;
}

const readExact: typeof parquetReadObjects = (options) =>
  parquetReadObjects({
    ...options,
    parsers: { timestampFromMicroseconds: (value: bigint) => value },
  });

interface Chunk {
  readonly start: number;
  readonly end: number;
  readonly bytes: ArrayBuffer;
}

const cachedBuffer = (
  lake: EventLake,
  path: string,
  byteLength: number,
): AsyncBuffer => {
  let chunks: Chunk[] = [];
  const held = () =>
    chunks.reduce((total, { bytes }) => total + bytes.byteLength, 0);
  return {
    byteLength,
    slice: (start, end = byteLength) => {
      const found = chunks.find(
        (chunk) => chunk.start <= start && end <= chunk.end,
      );
      if (found !== undefined) {
        chunks = [...chunks.filter((chunk) => chunk !== found), found];
        return found.bytes.slice(start - found.start, end - found.start);
      }
      const ahead =
        end - start > READ_AHEAD.from ? READ_AHEAD.large : READ_AHEAD.small;
      const through = Math.min(byteLength, Math.max(end, start + ahead));
      return Effect.runPromise(
        Effect.map(lake.read(path, start, through - start), (bytes) => {
          chunks.push({ start, end: through, bytes });
          while (chunks.length > 1 && held() > CACHED_BYTES) {
            chunks.shift();
          }
          return bytes.slice(0, end - start);
        }),
      );
    },
  };
};

export const openFile = (lake: EventLake, path: string, size: number) =>
  Effect.gen(function* () {
    const buffer = cachedBuffer(lake, path, size);
    const metadata = yield* Effect.tryPromise({
      try: () => parquetMetadataAsync(buffer),
      catch: tableError(`couldn't read ${path}`),
    });
    const columns = metadata.schema.slice(1);
    if (columns.some((column) => (column.num_children ?? 0) > 0)) {
      return yield* new NestedColumns({ path });
    }
    let rows = 0;
    const groupEnds = metadata.row_groups.map((group) => {
      rows += Number(group.num_rows);
      return rows;
    });
    const read = rowReader({ file: buffer, footer: metadata }, readExact);
    const file: OpenFile = {
      path,
      buffer,
      metadata,
      columns,
      groupEnds,
      rows,
      rowsAt: (rowStart, rowEnd, names) =>
        Effect.mapError(
          read(rowStart, rowEnd, names),
          tableError(`couldn't read ${path}`),
        ),
    };
    return file;
  });

export const groupEndAfter = ({ groupEnds, rows }: OpenFile, row: number) =>
  groupEnds.find((end) => end > row) ?? rows;

export const erasedIn = (file: OpenFile, erased: ErasedRows) =>
  Effect.gen(function* () {
    const projects = new Set<number>();
    let events: readonly ArrivedEvent[] = [];
    let to = 0;
    while (to < file.rows) {
      const rows = yield* file.rowsAt(
        to,
        Math.min(groupEndAfter(file, to), to + SCANNED_ROWS),
        ERASED_COLUMNS,
      );
      to += rows.length;
      for (const row of rows) {
        const projectId = erased.projectOf(row);
        if (projectId !== null) {
          projects.add(projectId);
        }
      }
      events = oldestOfEach([
        ...events,
        ...rows.flatMap((row) => erased.eventOf(row) ?? []),
      ]);
    }
    return { projects: [...projects], events };
  });
