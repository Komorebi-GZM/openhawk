import { Clock, Data, Effect } from "effect";
import { icebergManifests } from "icebird";
import {
  writeDataManifest,
  writeExistingDataManifest,
} from "icebird/src/write/manifest.js";
import { normalizeDayPartition } from "icebird/src/write/partition.js";
import {
  buildPartitionSummaries,
  buildSnapshotUpdate,
  loadPriorManifests,
} from "icebird/src/write/snapshot.js";
import { newSnapshotId } from "icebird/src/write/stage.js";

import type {
  DataFile,
  ManifestEntry,
  Resolver,
  TableMetadata,
} from "../../cloud/lake/iceberg.ts";
import { LakeTableError, tableError } from "../../cloud/lake/iceberg.ts";
import type { QueryFailure } from "../../db/failure.ts";
import { erasureSummary, hasErasure } from "./erasure-snapshot.ts";
import { currentSchema } from "./event-file-stats.ts";
import type { EventLake } from "./event-files.ts";

type Manifest = Parameters<
  typeof buildSnapshotUpdate
>[0]["newManifests"][number];

class SourceGone extends Data.TaggedError("SourceGone")<{
  readonly path: string;
}> {
  public override readonly message =
    "The file being rewritten is no longer in the table";
}

export interface Swap {
  readonly source: string;
  readonly token: string;
  readonly added: readonly DataFile[];
  readonly clear: Effect.Effect<boolean>;
  readonly track: (
    paths: readonly string[],
  ) => Effect.Effect<void, QueryFailure>;
}

const unusable = (message: string) => new LakeTableError({ message });

const isLive = ({ status, data_file: file }: ManifestEntry) =>
  status !== 2 && file.content === 0;

export const liveFiles = (metadata: TableMetadata, resolver: Resolver) =>
  Effect.tryPromise({
    try: () => icebergManifests({ metadata, resolver }),
    catch: tableError("couldn't read the manifests"),
  }).pipe(
    Effect.map((manifests) =>
      manifests
        .flatMap(({ entries }) => entries.filter((entry) => isLive(entry)))
        .map((entry) => entry.data_file),
    ),
  );

const writeTo = (
  resolver: Resolver,
  path: string,
  write: (writer: ReturnType<NonNullable<Resolver["writer"]>>) => unknown,
) =>
  Effect.gen(function* () {
    const { writer: open } = resolver;
    if (open === undefined) {
      return yield* unusable("the lake can't be written");
    }
    const failed = tableError(`couldn't write ${path}`);
    const writer = yield* Effect.tryPromise({
      try: () => Promise.resolve(open(path)),
      catch: failed,
    });
    yield* Effect.tryPromise({
      try: () => Promise.resolve(write(writer)),
      catch: failed,
    });
    return BigInt(writer.offset);
  });

const rowsIn = (files: readonly DataFile[]) =>
  files.reduce((total, file) => total + file.record_count, 0n);

const bytesIn = (files: readonly DataFile[]) =>
  files.reduce((total, file) => total + file.file_size_in_bytes, 0n);

const oldestSequence = (entries: readonly ManifestEntry[], own: bigint) => {
  let oldest = own;
  for (const { sequence_number: sequence = own } of entries) {
    oldest = sequence < oldest ? sequence : oldest;
  }
  return oldest;
};

const stageSwap = (
  metadata: TableMetadata,
  resolver: Resolver,
  { source, token, added, track }: Swap,
) =>
  Effect.gen(function* () {
    if (metadata["format-version"] !== 2) {
      return yield* unusable("the events table isn't format version 2");
    }
    const failed = tableError("couldn't read the manifests");
    const priors = yield* Effect.tryPromise({
      try: () => loadPriorManifests(metadata, resolver),
      catch: failed,
    });
    if (priors.some((manifest) => manifest.content !== 0)) {
      return yield* unusable("the events table has delete files");
    }
    const listed = yield* Effect.tryPromise({
      try: () => icebergManifests({ metadata, resolver }),
      catch: failed,
    });
    const holder = listed.find(({ entries }) =>
      entries.some(
        (entry) => isLive(entry) && entry.data_file.file_path === source,
      ),
    );
    const replaced = priors.find(
      (manifest) => manifest.manifest_path === holder?.url,
    );
    if (holder === undefined || replaced === undefined) {
      return yield* new SourceGone({ path: source });
    }
    const schema = currentSchema(metadata);
    const spec = metadata["partition-specs"].find(
      (candidate) => candidate["spec-id"] === replaced.partition_spec_id,
    );
    if (schema === undefined || spec === undefined) {
      return yield* unusable("the table has no schema or partition spec");
    }
    const live = listed.flatMap(({ entries }) =>
      entries.filter((entry) => isLive(entry)),
    );
    const kept = live.filter((entry) => entry.data_file.file_path !== source);
    const beside: ManifestEntry[] = [];
    for (const entry of holder.entries) {
      if (isLive(entry) && entry.data_file.file_path !== source) {
        beside.push({ ...entry, status: 0 });
      }
    }
    const snapshotId = newSnapshotId(metadata);
    const sequenceNumber = BigInt(metadata["last-sequence-number"]) + 1n;
    const manifestUuid = crypto.randomUUID();
    const manifestAt = (name: "added" | "kept") =>
      `${metadata.location}/metadata/${manifestUuid}-${name}.avro`;
    yield* track([
      ...(beside.length > 0 ? [manifestAt("kept")] : []),
      ...(added.length > 0 ? [manifestAt("added")] : []),
    ]);
    const common = {
      partition_spec_id: spec["spec-id"],
      content: 0,
      sequence_number: sequenceNumber,
      added_snapshot_id: snapshotId,
      deleted_files_count: 0,
      deleted_rows_count: 0n,
    } as const;
    const newManifests: Manifest[] = [];
    if (beside.length > 0) {
      const path = manifestAt("kept");
      const length = yield* writeTo(resolver, path, (writer) =>
        writeExistingDataManifest({
          writer,
          schema,
          partitionSpec: spec,
          entries: beside,
          formatVersion: 2,
        }),
      );
      newManifests.push({
        ...common,
        manifest_path: path,
        manifest_length: length,
        min_sequence_number: oldestSequence(beside, sequenceNumber),
        added_files_count: 0,
        existing_files_count: beside.length,
        added_rows_count: 0n,
        existing_rows_count: rowsIn(beside.map((entry) => entry.data_file)),
        partitions: replaced.partitions ?? [],
      });
    }
    if (added.length > 0) {
      const path = manifestAt("added");
      const length = yield* writeTo(resolver, path, (writer) =>
        writeDataManifest({
          writer,
          schema,
          partitionSpec: spec,
          snapshotId,
          dataFiles: [...added],
          formatVersion: 2,
        }),
      );
      newManifests.push({
        ...common,
        manifest_path: path,
        manifest_length: length,
        min_sequence_number: sequenceNumber,
        added_files_count: added.length,
        existing_files_count: 0,
        added_rows_count: rowsIn(added),
        existing_rows_count: 0n,
        partitions: buildPartitionSummaries(
          added.map((file) => normalizeDayPartition(file.partition, spec)),
          schema,
          spec,
        ),
      });
    }
    const keptFiles = kept.map((entry) => entry.data_file);
    const all = [...keptFiles, ...added];
    const gone = live
      .map((entry) => entry.data_file)
      .filter((file) => file.file_path === source);
    const timestampMs = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: () =>
        buildSnapshotUpdate({
          tableUrl: metadata.location,
          metadata,
          resolver,
          snapshotId,
          sequenceNumber,
          manifestUuid,
          timestampMs,
          formatVersion: 2,
          newManifests,
          summary: {
            operation: added.length === 0 ? "delete" : "overwrite",
            ...erasureSummary(token),
            "added-data-files": String(added.length),
            "added-records": String(rowsIn(added)),
            "added-files-size": String(bytesIn(added)),
            "deleted-data-files": String(gone.length),
            "deleted-records": String(rowsIn(gone)),
            "removed-files-size": String(bytesIn(gone)),
            "total-data-files": String(all.length),
            "total-records": String(rowsIn(all)),
            "total-files-size": String(bytesIn(all)),
            "total-delete-files": "0",
            "total-position-deletes": "0",
            "total-equality-deletes": "0",
          },
          writtenFiles: newManifests.map(({ manifest_path: path }) => path),
          priorManifests: priors,
          skipPriorManifestPaths: new Set([replaced.manifest_path]),
          mergeManifests: false,
        }),
      catch: tableError("couldn't stage the rewrite"),
    });
  });

const SWAP_ATTEMPTS = 8;

export const swapFile = (lake: EventLake, first: TableMetadata, swap: Swap) =>
  Effect.gen(function* () {
    let metadata = first;
    for (let attempt = 1; ; attempt += 1) {
      const staged = yield* stageSwap(metadata, lake.resolver, swap);
      yield* swap.track(staged.writtenFiles);
      const conflict = yield* lake.commit(staged).pipe(
        Effect.as(null),
        Effect.catchTag("CommitConflict", (error) => Effect.succeed(error)),
      );
      if (conflict === null) {
        break;
      }
      metadata = yield* lake.load;
      if (hasErasure(metadata, swap.token)) {
        break;
      }
      yield* attempt < SWAP_ATTEMPTS ? Effect.void : Effect.fail(conflict);
      if (!(yield* swap.clear)) {
        break;
      }
    }
  });
