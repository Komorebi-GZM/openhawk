import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { ByteWriter, parquetWriteBuffer } from "hyparquet-writer";
import { writeManifestList } from "icebird/src/write/manifest-list.js";
import { writeDataManifest } from "icebird/src/write/manifest.js";

import sinkTable from "../../cloud/lake/fixtures/events-table.probed.json" with { type: "json" };
import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { consumePages, pageSource } from "./basin-consumer-source.ts";
import type { PageOptions } from "./basin-consumer-source.ts";
import { decodePage, fromParquet } from "./basin-page.ts";
import type { Position } from "./basin-page.ts";
import { pendingSnapshots } from "./basin-snapshots.ts";
import type { LakeTable } from "./event-tables.ts";
import type { StreamRecord } from "./stream-record.ts";

const instant = "2026-12-20T01:02:03.000Z";
const row: StreamRecord = {
  project_id: 9,
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "click",
  distinct_id: "bob",
  timestamp: instant,
  received_at: instant,
  session_id: null,
  kind: "event",
  properties: "{}",
  request_index: 0,
};
const metadata: TableMetadata = {
  "format-version": 2,
  location: "s3://test",
  "last-sequence-number": 3,
  "last-updated-ms": 0,
  "last-column-id": 1,
  "current-schema-id": 1,
  schemas: [],
  "default-spec-id": 0,
  "partition-specs": sinkTable.metadata["partition-specs"],
  "last-partition-id": 1000,
  "sort-orders": [{ "order-id": 0, fields: [] }],
  "default-sort-order-id": 0,
  "table-uuid": "catalog",
  "current-snapshot-id": 3,
  snapshots: [
    {
      "timestamp-ms": 0,
      "sequence-number": 3,
      "manifest-list": "manifest-3",
      "snapshot-id": 3,
      "parent-snapshot-id": 2,
      summary: {
        operation: "append",
        "added-records": "3",
        "added-data-files": "1",
      },
    },
    {
      "timestamp-ms": 0,
      "sequence-number": 1,
      "manifest-list": "manifest-1",
      "snapshot-id": 1,
      summary: {
        operation: "append",
        "added-records": "3",
        "added-data-files": "1",
      },
    },
    {
      "timestamp-ms": 0,
      "sequence-number": 2,
      "manifest-list": "manifest-2",
      "snapshot-id": 2,
      "parent-snapshot-id": 1,
      summary: { operation: "replace" },
    },
  ],
};
const bytes = parquetWriteBuffer({
  columnData: [
    ...Object.entries(row)
      .filter(([, value]) => typeof value === "string" && value !== instant)
      .map(([name, value]) => ({
        name,
        data: [value, value, value],
        type: "STRING" as const,
      })),
    {
      name: "timestamp",
      data: [new Date(instant), new Date(instant), new Date(0)],
      type: "TIMESTAMP",
    },
    {
      name: "received_at",
      data: [new Date(instant), new Date(instant), new Date(0)],
      type: "TIMESTAMP",
    },
    { name: "project_id", data: [9n, 9n, 9n], type: "INT64" },
    { name: "request_index", data: [0n, 1n, 2n], type: "INT64" },
  ],
});
const archive = new Map<string, ArrayBuffer>();
beforeAll(async () => {
  await Promise.all(
    [1n, 3n].map(async (snapshotId) => {
      const writer = new ByteWriter();
      const path = `data-${String(snapshotId)}`;
      archive.set(path, bytes);
      await writeDataManifest({
        writer,
        snapshotId,
        schema: { type: "struct", "schema-id": 1, fields: [] },
        partitionSpec: { "spec-id": 0, fields: [] },
        dataFiles: [
          {
            content: 0,
            file_path: path,
            file_format: "parquet",
            partition: {},
            record_count: 3n,
            file_size_in_bytes: BigInt(bytes.byteLength),
          },
        ],
      });
      const key = `entries-${String(snapshotId)}`;
      archive.set(key, writer.getBuffer());
      const list = new ByteWriter();
      await writeManifestList({
        writer: list,
        snapshotId,
        sequenceNumber: snapshotId,
        manifests: [
          {
            manifest_path: key,
            manifest_length: BigInt(writer.getBuffer().byteLength),
            partition_spec_id: 0,
            content: 0,
            sequence_number: snapshotId,
            min_sequence_number: snapshotId,
            added_snapshot_id: snapshotId,
            added_files_count: 1,
            existing_files_count: 0,
            deleted_files_count: 0,
            added_rows_count: 3n,
            existing_rows_count: 0n,
            deleted_rows_count: 0n,
          },
        ],
      });
      archive.set(`manifest-${String(snapshotId)}`, list.getBuffer());
    }),
  );
});
const lakeError = (message: string): unknown =>
  expect.objectContaining({ _tag: "LakeTableError", message });
const refusal = (message: string) => Result.fail(lakeError(message));
const table: Pick<LakeTable, "resolver"> = {
  resolver: {
    reader: (path) => {
      const value = archive.get(path);
      if (!value) {
        throw new Error("Unknown file");
      }
      return Promise.resolve(value);
    },
  },
};
const withSummary = (change: object) => {
  const changed = structuredClone(metadata);
  Object.assign(changed.snapshots?.[1]?.summary ?? {}, change);
  return changed;
};
const refusedBeforeCommit = (
  lake: TableMetadata,
  cursor: Position | null,
  readRows?: PageOptions["readRows"],
) =>
  Effect.flip(
    consumePages(
      table,
      lake,
      cursor,
      { limit: 2, budget: 10, ...(readRows && { readRows }) },
      () => Effect.die("committed"),
    ),
  );
describe("Basin append projection", () => {
  it("reports snapshot-relative offsets and propagates schema and runtime failures", () => {
    const next = { table: "catalog", parent: "9", child: null, offset: 0 };
    const result = Result.getOrThrow(
      decodePage(
        [
          row,
          { ...row, properties: "{" },
          row,
          { ...row, event: "x".repeat(1601) },
        ],
        next,
        "9",
        512,
      ),
    );
    expect(result.rows).toHaveLength(2);
    expect(result.rejected).toEqual({
      snapshot: "9",
      offsets: [513, 515],
      reasons: ["stream_record", "stream_record"],
    });
    const span = { snapshot: "9", file: null, start: 512, end: 516, bytes: 0 };
    expect(result.span).toEqual({ ...span, reason: "file-end" });
    const { kind, ...missing } = row;
    expect(kind).toBe("event");
    expect(decodePage([missing], next, "9", 0)).toEqual(
      refusal("Missing required Basin column"),
    );
    expect(
      decodePage(
        [{ ...row, project_id: 9_007_199_254_740_993n }],
        next,
        "9",
        0,
      ),
    ).toEqual(refusal("Unsafe Iceberg count"));
  });

  it.effect(
    "resumes inside real Parquet, skips compaction and includes late data",
    () =>
      Effect.gen(function* test() {
        const seen: number[] = [];
        const state: { cursor: Position | null } = { cursor: null };
        const tick = (budget: number) =>
          Effect.suspend(() =>
            consumePages(
              table,
              metadata,
              state.cursor,
              { limit: 2, budget },
              (expected, page) => {
                expect(expected).toEqual(state.cursor);
                state.cursor = page.next;
                for (const record of page.rows) {
                  seen.push(record.request_index);
                  if (record.request_index === 2) {
                    expect(record.timestamp).toBe(new Date(0).toISOString());
                  }
                }
                return Effect.succeed(true);
              },
            ),
          );
        expect((yield* tick(1)).consumed).toBe(2);
        expect(state.cursor).toMatchObject({ child: "1", offset: 2 });
        expect((yield* tick(10)).consumed).toBe(4);
        expect((yield* tick(10)).consumed).toBe(0);
        expect(seen).toEqual([0, 1, 2, 0, 1, 2]);
      }),
  );
  it.effect("does not start a transaction after the deadline", () =>
    Effect.gen(function* test() {
      let calls = 0;
      const result = yield* consumePages(
        table,
        metadata,
        null,
        {
          limit: 2,
          budget: 5,
          deadline: { now: Effect.succeed(1), startMs: 0, budgetMs: 0 },
        },
        () => {
          calls++;
          return Effect.succeed(true);
        },
      );
      expect(calls).toBe(0);
      expect(result.status).toBe("tick deadline reached");
    }),
  );
  it.effect.each([
    {
      change: { operation: "overwrite" },
      message: "Unclassified Basin mutation",
    },
    { change: { "added-records": "4" }, message: "Incomplete Basin append" },
  ])(
    "commits nothing for a snapshot refused with $message",
    ({ change, message }) =>
      Effect.gen(function* test() {
        expect(yield* refusedBeforeCommit(withSummary(change), null)).toEqual(
          lakeError(message),
        );
      }),
  );
  it.effect("stops on a losing cursor race", () =>
    Effect.gen(function* test() {
      let calls = 0;
      const result = yield* consumePages(
        table,
        metadata,
        null,
        { limit: 1, budget: 10 },
        () => {
          calls++;
          return Effect.succeed(false);
        },
      );
      expect(calls).toBe(1);
      expect(result.consumed).toBe(0);
    }),
  );
  it("refuses expired ancestry, a foreign table and a missing partial snapshot", () => {
    expect(
      pendingSnapshots(
        { ...metadata, snapshots: (metadata.snapshots ?? []).slice(0, 2) },
        null,
      ),
    ).toEqual(refusal("Incomplete Basin ancestry"));
    expect(
      pendingSnapshots(metadata, {
        table: "other",
        parent: "2",
        child: null,
        offset: 0,
      }),
    ).toEqual(refusal("Invalid or foreign Basin cursor"));
    expect(
      pendingSnapshots(metadata, {
        table: "catalog",
        parent: "1",
        child: "3",
        offset: 2,
      }),
    ).toEqual(refusal("Basin branch changed"));
  });
  it.effect("refuses a short read and an offset past the append", () =>
    Effect.gen(function* test() {
      const past = { table: "catalog", parent: null, child: "1", offset: 3 };
      expect(
        yield* refusedBeforeCommit(metadata, null, () => Promise.resolve([])),
      ).toEqual(lakeError("Short Basin page"));
      expect(yield* refusedBeforeCommit(metadata, past)).toEqual(
        lakeError("Invalid append offset"),
      );
    }),
  );
  it("rejects unsafe integers and missing event fields", () => {
    expect(fromParquet({ ...row, project_id: 9_007_199_254_740_993n })).toEqual(
      refusal("Unsafe Iceberg count"),
    );
    expect(Result.isFailure(fromParquet({ ...row, kind: undefined }))).toBe(
      true,
    );
  });
});

describe("immutable file read budget", () => {
  it.effect(
    "preserves overlapping ranges and the tail with one object read",
    () =>
      Effect.gen(function* test() {
        const data = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer;
        let calls = 0;
        const file = yield* pageSource({
          byteLength: data.byteLength,
          slice(start, end) {
            calls += 1;
            return data.slice(start, end);
          },
        });
        const ranges = [
          [0, 4],
          [2, 5],
          [3, 6],
          [6, 6],
        ] as const;
        expect(
          yield* Effect.promise(async () =>
            Promise.all(
              ranges.map(([start, end]) =>
                Promise.resolve(file.slice(start, end)),
              ),
            ),
          ),
        ).toEqual(ranges.map(([start, end]) => data.slice(start, end)));
        expect(yield* Effect.promise(async () => file.slice(4))).toEqual(
          data.slice(4),
        );
        expect(calls).toBe(1);
      }),
  );
  it.effect("refuses short files and streams larger files", () =>
    Effect.gen(function* test() {
      const short = { byteLength: 12, slice: () => new ArrayBuffer(11) };
      const refused = yield* Effect.flip(pageSource(short));
      expect(refused.message).toContain("Short Basin file");
      const large = { ...short, byteLength: 16 * 1024 * 1024 + 1 };
      expect(yield* pageSource(large)).toBe(large);
    }),
  );
});
