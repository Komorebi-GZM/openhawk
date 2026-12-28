import { Effect, Result } from "effect";
import {
  fetchManifestEntries,
  icebergManifestList,
} from "icebird/src/manifest.js";
import { normalizeDayPartition } from "icebird/src/write/partition.js";

import type {
  DataFile,
  ManifestEntry,
  TableMetadata,
} from "../../cloud/lake/iceberg.ts";
import { tableError } from "../../cloud/lake/iceberg.ts";
import { number, refused } from "./basin-page.ts";
import type { Position } from "./basin-page.ts";
import { isErasure } from "./erasure-snapshot.ts";
import type { LakeTable } from "./event-tables.ts";

type Snapshot = NonNullable<TableMetadata["snapshots"]>[number];
export const sid = (value: number | bigint) => {
  if (typeof value === "number") {
    return Result.map(number(value), String);
  }
  return typeof value === "bigint"
    ? Result.succeed(String(value))
    : refused("Missing snapshot ID");
};
export const pendingSnapshots = (
  metadata: TableMetadata,
  cursor: Position | null,
) =>
  Result.gen(function* () {
    const uuid = metadata["table-uuid"];
    if (
      !uuid ||
      (cursor &&
        (cursor.table !== uuid ||
          (yield* number(cursor.offset)) !== cursor.offset ||
          (cursor.child === null && cursor.offset !== 0)))
    ) {
      return yield* refused("Invalid or foreign Basin cursor");
    }
    const snapshots = metadata.snapshots ?? [];
    const current = metadata["current-snapshot-id"] ?? -1;
    if (String(current) === "-1") {
      if (
        cursor ||
        snapshots.length > 0 ||
        metadata["last-sequence-number"] !== 0 ||
        (metadata["snapshot-log"]?.length ?? 0) > 0 ||
        Object.keys(metadata.refs ?? {}).length > 0
      ) {
        return yield* refused("Missing Basin head");
      }
      return [];
    }
    const byId = new Map<string, Snapshot>();
    for (const snap of snapshots) {
      byId.set(yield* sid(snap["snapshot-id"]), snap);
    }
    if (!byId.has(yield* sid(current))) {
      return yield* refused("Unknown Basin head");
    }
    if (byId.size !== snapshots.length) {
      return yield* refused("Duplicate snapshot");
    }
    const pending: Snapshot[] = [];
    let id: string | null = yield* sid(current);
    while (id !== (cursor?.parent ?? null)) {
      const snapshot: Snapshot | undefined =
        id === null ? undefined : byId.get(id);
      if (!snapshot || pending.length >= snapshots.length) {
        return yield* refused("Incomplete Basin ancestry");
      }
      pending.push(snapshot);
      const parent: number | bigint | undefined =
        snapshot["parent-snapshot-id"];
      id = parent === undefined ? null : yield* sid(parent);
    }
    pending.reverse();
    if (
      cursor !== null &&
      cursor.child !== null &&
      (!pending[0] || (yield* sid(pending[0]["snapshot-id"])) !== cursor.child)
    ) {
      return yield* refused("Basin branch changed");
    }
    return pending;
  });
const count = (snap: string | undefined) =>
  snap === undefined || !/^\d+$/u.test(snap)
    ? refused("Missing append summary")
    : number(BigInt(snap));
export const recordCount = (files: readonly DataFile[]) =>
  Result.gen(function* () {
    let total = 0;
    for (const data of files) {
      total += yield* number(data.record_count);
    }
    return total;
  });
export const read = <Value>(request: () => Promise<Value>) =>
  Effect.tryPromise({ try: request, catch: tableError("Basin read failed") });

const dayOf = (metadata: TableMetadata, entry: ManifestEntry) => {
  const spec = metadata["partition-specs"].find(
    (candidate) => candidate["spec-id"] === entry.partition_spec_id,
  );
  const field = spec?.fields.find(({ transform }) => transform === "day");
  if (spec === undefined || field === undefined) {
    return 0;
  }
  const { partition } = entry.data_file;
  return Number(normalizeDayPartition(partition, spec)[field.name] ?? 0);
};

export const appendedFiles = (
  table: Pick<LakeTable, "resolver">,
  metadata: TableMetadata,
  snap: Snapshot,
) =>
  Effect.gen(function* () {
    const operation = snap.summary.operation;
    if (operation === "replace" || isErasure(snap)) {
      return [];
    }
    if (operation !== "append") {
      return yield* Effect.fromResult(refused("Unclassified Basin mutation"));
    }
    const { manifests } = yield* read(() =>
      icebergManifestList({
        metadata,
        resolver: table.resolver,
        snapshotId: snap["snapshot-id"],
      }),
    );
    const child = yield* Effect.fromResult(sid(snap["snapshot-id"]));
    const files: DataFile[] = [];
    const days = new Map<DataFile, number>();
    for (const manifest of manifests) {
      const added = yield* Effect.fromResult(sid(manifest.added_snapshot_id));
      if (added !== child) {
        continue;
      }
      if (manifest.content !== 0 || manifest.deleted_files_count !== 0) {
        return yield* Effect.fromResult(
          refused("Unexpected deletion during append"),
        );
      }
      for (const entry of yield* read(() =>
        fetchManifestEntries(manifest, table.resolver),
      )) {
        if (entry.status === 0) {
          continue;
        }
        if (
          entry.status !== 1 ||
          entry.snapshot_id === undefined ||
          (yield* Effect.fromResult(sid(entry.snapshot_id))) !== child ||
          entry.data_file.content !== 0 ||
          entry.data_file.file_format.toLowerCase() !== "parquet"
        ) {
          return yield* Effect.fromResult(refused("Unexpected append entry"));
        }
        files.push(entry.data_file);
        days.set(entry.data_file, dayOf(metadata, entry));
      }
    }
    if (
      files.length !==
        (yield* Effect.fromResult(count(snap.summary["added-data-files"]))) ||
      new Set(files.map((data) => data.file_path)).size !== files.length ||
      (yield* Effect.fromResult(recordCount(files))) !==
        (yield* Effect.fromResult(count(snap.summary["added-records"])))
    ) {
      return yield* Effect.fromResult(refused("Incomplete Basin append"));
    }
    return files.toSorted(
      (left, right) =>
        (days.get(left) ?? 0) - (days.get(right) ?? 0) ||
        (left.file_path < right.file_path ? -1 : 1),
    );
  });
