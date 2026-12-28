import { expect } from "@effect/vitest";
import { Data, Effect, Exit } from "effect";
import { ByteWriter, parquetWriteBuffer } from "hyparquet-writer";
import { writeManifestList } from "icebird/src/write/manifest-list.js";
import { writeDataManifest } from "icebird/src/write/manifest.js";

import sinkTable from "../../cloud/lake/fixtures/events-table.probed.json" with { type: "json" };
import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { consumePages, PAGE_ROWS } from "../storage/basin-consumer-source.ts";
import type {
  Page,
  PageOptions,
  Position,
} from "../storage/basin-consumer-source.ts";
import type { FlushReason, FoldProbe } from "../storage/basin-page.ts";
import type { LakeTable } from "../storage/event-tables.ts";
import { FoldTelemetry } from "../storage/fold-telemetry.ts";
import { withDateDays } from "./cloudflare-manifest.ts";

export type Column = (index: number) => unknown;
export interface FoldFile {
  rows: number;
  data: ArrayBuffer;
  day?: number;
}
const at = Date.parse("2026-12-20T00:00:00.000Z");
const padded = (value: number, width: number) =>
  String(value).padStart(width, "0");
export const eventColumns = (tag: number): Record<string, Column> => ({
  uuid: (index) =>
    `0193f6d2-7c1e-7000-8${padded(tag, 3)}-${padded(index + 1, 12)}`,
  distinct_id: (index) => `actor${index % 7}`,
  event: () => "click",
  kind: () => "event",
  project_id: () => 1n,
  request_index: (index) => BigInt(index),
  timestamp: (index) => new Date(at + index),
  received_at: (index) => new Date(at + index),
  properties: (index) => JSON.stringify({ value: index }),
});
const typeOf = (sample: unknown) => {
  if (typeof sample === "bigint") {
    return "INT64" as const;
  }
  return sample instanceof Date ? ("TIMESTAMP" as const) : ("STRING" as const);
};
export const parquetFile = (
  rows: number,
  columns: Record<string, Column>,
  rowGroupSize = 1000,
): FoldFile => {
  const indices = Array.from({ length: rows }, (_value, index) => index);
  const data = parquetWriteBuffer({
    rowGroupSize,
    columnData: Object.entries(columns).map(([name, column]) => {
      const values = indices.map((index) => column(index));
      return { name, data: values, type: typeOf(values[0]) };
    }),
  });
  return { rows, data };
};

const DAY = {
  "source-id": 1,
  "field-id": 1000,
  name: "__ingest_ts_day",
  transform: "day",
} as const;
const writeSnapshot = async (
  archive: Map<string, ArrayBuffer>,
  files: readonly FoldFile[],
  id: number,
) => {
  let total = 0;
  for (const file of files) {
    total += file.rows;
  }
  const writer = new ByteWriter();
  const dataFiles = files.map(({ rows, data, day = 0 }, part) => {
    const path = `s${id}/part-${padded(part, 3)}`;
    archive.set(path, data);
    return {
      content: 0 as const,
      file_path: path,
      file_format: "parquet" as const,
      partition: { [DAY.name]: day },
      record_count: BigInt(rows),
      file_size_in_bytes: BigInt(data.byteLength),
    };
  });
  await writeDataManifest({
    writer,
    snapshotId: BigInt(id),
    schema: {
      type: "struct",
      "schema-id": 1,
      fields: [
        { id: 1, name: "__ingest_ts", required: true, type: "timestamp" },
      ],
    },
    partitionSpec: { "spec-id": 0, fields: [DAY] },
    dataFiles,
  });
  const entries = withDateDays(writer.getBytes());
  archive.set(`entries-${id}`, Uint8Array.from(entries).buffer);
  const list = new ByteWriter();
  await writeManifestList({
    writer: list,
    snapshotId: BigInt(id),
    sequenceNumber: BigInt(id),
    manifests: [
      {
        manifest_path: `entries-${id}`,
        manifest_length: BigInt(entries.byteLength),
        partition_spec_id: 0,
        content: 0,
        sequence_number: BigInt(id),
        min_sequence_number: BigInt(id),
        added_snapshot_id: BigInt(id),
        added_files_count: files.length,
        existing_files_count: 0,
        deleted_files_count: 0,
        added_rows_count: BigInt(total),
        existing_rows_count: 0n,
        deleted_rows_count: 0n,
      },
    ],
  });
  archive.set(`manifest-${id}`, list.getBuffer());
  return {
    "timestamp-ms": 0,
    "sequence-number": id,
    "manifest-list": `manifest-${id}`,
    "snapshot-id": id,
    ...(id === 1 ? {} : { "parent-snapshot-id": id - 1 }),
    summary: {
      operation: "append",
      "added-records": String(total),
      "added-data-files": String(files.length),
    },
  };
};

export const foldLake = async (snapshots: readonly (readonly FoldFile[])[]) => {
  const archive = new Map<string, ArrayBuffer>();
  const entries: NonNullable<TableMetadata["snapshots"]> = await Promise.all(
    snapshots.map((files, index) => writeSnapshot(archive, files, index + 1)),
  );
  const metadata: TableMetadata = {
    "format-version": 2,
    location: "s3://fold",
    "last-sequence-number": entries.length,
    "last-updated-ms": 0,
    "last-column-id": 1,
    "current-schema-id": 1,
    schemas: [],
    "default-spec-id": 0,
    "partition-specs": sinkTable.metadata["partition-specs"],
    "last-partition-id": 1000,
    "sort-orders": [{ "order-id": 0, fields: [] }],
    "default-sort-order-id": 0,
    "table-uuid": "fold",
    "current-snapshot-id": entries.length === 0 ? -1 : entries.length,
    snapshots: entries,
  };
  const table: Pick<LakeTable, "resolver"> = {
    resolver: {
      reader: (path) => {
        const value = archive.get(path);
        if (!value) {
          throw new Error(`Unknown file ${path}`);
        }
        return Promise.resolve(value);
      },
    },
  };
  return { archive, metadata, table };
};

class Crash extends Data.TaggedError("Crash") {}
export interface Lake {
  table: Pick<LakeTable, "resolver">;
  metadata: TableMetadata;
}
export type TickOptions = Omit<PageOptions, "limit" | "budget"> & {
  budget?: number;
};
export interface Commit {
  page: Page;
  expected: Position | null;
}
export interface TickState {
  cursor: Position | null;
  log: Commit[];
}
export type Fate = "ok" | "cas" | "crash";
export const freshState = (): TickState => ({ cursor: null, log: [] });

export const tick = (
  lake: Lake,
  state: TickState,
  options: TickOptions = {},
  fate: (attempt: number) => Fate = () => "ok",
  onCommit?: () => void,
) => {
  let attempt = 0;
  const { budget = 320, ...rest } = options;
  return Effect.exit(
    consumePages(
      lake.table,
      lake.metadata,
      state.cursor,
      { limit: PAGE_ROWS, budget, ...rest },
      (expected, page) =>
        Effect.suspend(() => {
          onCommit?.();
          const outcome = fate(attempt++);
          if (outcome === "crash") {
            return Effect.fail(new Crash());
          }
          if (outcome === "cas") {
            return Effect.succeed(false);
          }
          expect(expected).toEqual(state.cursor);
          state.log.push({ page, expected });
          state.cursor = page.next;
          return Effect.succeed(true);
        }),
    ),
  );
};
export type TickExit = Effect.Success<ReturnType<typeof tick>>;
export const caughtUp = (exit: TickExit) =>
  Exit.isSuccess(exit) && exit.value.status.startsWith("caught up");
export const statusOf = (exit: TickExit) =>
  Exit.isSuccess(exit) ? exit.value.status : null;

class SequenceUnfinished extends Data.TaggedError("SequenceUnfinished")<{
  readonly message: string;
}> {}

export const sequential = <Failure, Requirements>(
  limit: number,
  step: (index: number) => Effect.Effect<boolean, Failure, Requirements>,
): Effect.Effect<number, Failure, Requirements> => {
  const from = (index: number): Effect.Effect<number, Failure, Requirements> =>
    index >= limit
      ? Effect.die(
          new SequenceUnfinished({ message: "sequence did not finish" }),
        )
      : Effect.flatMap(step(index), (done) =>
          done ? Effect.succeed(index) : from(index + 1),
        );
  return Effect.suspend(() => from(0));
};
export const drain = (lake: Lake, options: TickOptions = {}) =>
  Effect.suspend(() => {
    const state = freshState();
    return Effect.as(
      sequential(200, () => Effect.map(tick(lake, state, options), caughtUp)),
      state,
    );
  });
export const uuids = (log: readonly Commit[]) =>
  log.flatMap(({ page }) => page.rows.map((row) => row.uuid));

export interface PageRecord {
  commit: number;
  snapshotId: string;
  key: string | null;
  start: number;
  end: number;
  rows: number;
  bytes: number;
  reason: FlushReason;
  cursorBefore: Position | null;
  cursorAfter: Position;
  tickStartMs: number | null;
  budgetMs: number | null;
  commitReserveMs: number | null;
  deadlineDecisionMs: number;
  remainingMs: number | null;
  maxFetchSoFarMs: number;
  maxCommitSoFarMs: number;
  commitStartMs: number;
  committedMs: number;
}
class PageRecorder extends FoldTelemetry {
  public readonly records: PageRecord[] = [];
  public override commit(outcome: Parameters<FoldProbe["commit"]>[0]) {
    super.commit(outcome);
    const { page, expected, committed, commitStartMs, committedMs } = outcome;
    if (!committed || !page.span || !page.decision) {
      return;
    }
    const { snapshot, file, start, end, bytes, reason } = page.span;
    this.records.push({
      commit: this.records.length,
      snapshotId: snapshot,
      key: file,
      start,
      end,
      rows: end - start,
      bytes,
      reason,
      cursorBefore: expected,
      cursorAfter: page.next,
      ...page.decision,
      commitStartMs,
      committedMs,
    });
  }
}
export const pageRecorder = () => {
  const probe = new PageRecorder();
  return { probe, records: probe.records };
};
export const lakeOf = (snapshots: readonly (readonly FoldFile[])[]) =>
  Effect.promise(() => foldLake(snapshots));
