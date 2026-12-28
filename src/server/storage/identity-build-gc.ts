import { Clock, Effect, Result } from "effect";
import { SecureRandom } from "effect/crypto";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { icebergManifests, restCatalogLoadTable } from "icebird";
import type { restCatalogConnect } from "icebird";
import { restCatalogUpdateTable } from "icebird/src/catalog/rest.js";
import { writeExistingDataManifest } from "icebird/src/write/manifest.js";
import {
  buildSnapshotUpdate,
  loadPriorManifests,
} from "icebird/src/write/snapshot.js";
import { newSnapshotId } from "icebird/src/write/stage.js";

import type {
  ManifestEntry,
  Resolver,
  TableMetadata,
} from "../../cloud/lake/iceberg.ts";
import type { CollectResult } from "./identity-build-rows.ts";
import {
  attempt,
  buildKey,
  IDENTITY_TABLE,
  IdentityBuildFailed,
} from "./identity-build-rows.ts";

export type RestCatalog = Awaited<ReturnType<typeof restCatalogConnect>>;
type Manifest = Parameters<
  typeof buildSnapshotUpdate
>[0]["newManifests"][number];

const COLLECT_ATTEMPTS = 8;

interface Affected {
  readonly manifest: Manifest;
  readonly survivors: readonly ManifestEntry[];
}

const fileKeys = (
  resolver: Resolver,
  entry: ManifestEntry,
  idsOf: Map<string, ReadonlySet<string>>,
) =>
  Effect.gen(function* keysOfFile() {
    const path = entry.data_file.file_path;
    const known = idsOf.get(path);
    if (known !== undefined) {
      return known;
    }
    const file = yield* attempt(() =>
      Promise.resolve(
        resolver.reader(path, Number(entry.data_file.file_size_in_bytes)),
      ),
    );
    const objects = yield* attempt(() =>
      parquetReadObjects({
        file,
        compressors,
        columns: ["project_id", "build_id"],
      }),
    );
    const ids: ReadonlySet<string> = new Set(
      objects.map((object) =>
        buildKey(Number(object["project_id"]), String(object["build_id"])),
      ),
    );
    idsOf.set(path, ids);
    return ids;
  });

const planDrop = (
  metadata: TableMetadata,
  resolver: Resolver,
  keys: ReadonlySet<string>,
  idsOf: Map<string, ReadonlySet<string>>,
) =>
  Effect.gen(function* plan() {
    const priors = yield* attempt(() => loadPriorManifests(metadata, resolver));
    const listed = yield* attempt(() =>
      icebergManifests({ metadata, resolver }),
    );
    const entriesOf = new Map(
      listed.map((manifest) => [manifest.url, manifest.entries]),
    );
    const affected: Affected[] = [];
    const mixed = new Set<string>();
    let files = 0;
    let rows = 0;
    for (const manifest of priors) {
      if (manifest.content !== 0) {
        continue;
      }
      const entries = (entriesOf.get(manifest.manifest_path) ?? []).filter(
        (entry) => entry.status !== 2,
      );
      const survivors: ManifestEntry[] = [];
      let dropped = 0;
      for (const entry of entries) {
        const ids = yield* fileKeys(resolver, entry, idsOf);
        const doomed = [...ids].filter((id) => keys.has(id));
        if (doomed.length > 0 && doomed.length === ids.size) {
          dropped += 1;
          rows += Number(entry.data_file.record_count);
        } else {
          for (const id of doomed) {
            mixed.add(id);
          }
          survivors.push(entry);
        }
      }
      if (dropped > 0) {
        files += dropped;
        affected.push({ manifest, survivors });
      }
    }
    return { priors, affected, mixed, files, rows };
  });

const toBigInt = (value: bigint | number) => BigInt(value);
const sequenceOf = (value: bigint | number | null | undefined) =>
  value === undefined || value === null ? undefined : BigInt(value);
const lastSequenceOf = (metadata: Partial<TableMetadata>) =>
  metadata["last-sequence-number"] ?? 0;

const unusable = (message: string) =>
  new IdentityBuildFailed({ cause: new Error(message) });

const formatVersionOf = (metadata: TableMetadata) => {
  const version = metadata["format-version"];
  return version === 2 || version === 3
    ? Effect.succeed<2 | 3>(version)
    : Effect.fail(unusable("identity_state format version not supported"));
};

const retainManifest = (
  metadata: TableMetadata,
  writerFn: NonNullable<Resolver["writer"]>,
  { manifest, survivors }: Affected,
  write: {
    readonly schema: TableMetadata["schemas"][number];
    readonly path: string;
    readonly snapshotId: bigint;
    readonly sequenceNumber: bigint;
    readonly formatVersion: 2 | 3;
  },
) =>
  Effect.gen(function* retain() {
    const spec = metadata["partition-specs"].find(
      (entry) => entry["spec-id"] === manifest.partition_spec_id,
    );
    if (spec === undefined) {
      return yield* unusable("identity_state partition spec not found");
    }
    const retained: ManifestEntry[] = [];
    let minSequence = write.sequenceNumber;
    let existingRows = 0n;
    for (const entry of survivors) {
      retained.push({ ...entry, status: 0 });
      const sequence = sequenceOf(entry.sequence_number);
      if (sequence !== undefined && sequence < minSequence) {
        minSequence = sequence;
      }
      existingRows += toBigInt(entry.data_file.record_count);
    }
    const manifestWriter = yield* attempt(() =>
      Promise.resolve(writerFn(write.path)),
    );
    yield* attempt(() =>
      Promise.resolve(
        writeExistingDataManifest({
          writer: manifestWriter,
          schema: write.schema,
          partitionSpec: spec,
          entries: retained,
          formatVersion: write.formatVersion,
        }),
      ),
    );
    const written: Manifest = {
      manifest_path: write.path,
      manifest_length: BigInt(manifestWriter.offset),
      partition_spec_id: spec["spec-id"],
      content: 0,
      sequence_number: write.sequenceNumber,
      min_sequence_number: minSequence,
      added_snapshot_id: write.snapshotId,
      added_files_count: 0,
      existing_files_count: retained.length,
      deleted_files_count: 0,
      added_rows_count: 0n,
      existing_rows_count: existingRows,
      deleted_rows_count: 0n,
      partitions: manifest.partitions ?? [],
    };
    return written;
  });

const stageDrop = (
  metadata: TableMetadata,
  resolver: Resolver,
  planned: Effect.Success<ReturnType<typeof planDrop>>,
) =>
  Effect.gen(function* stage() {
    const formatVersion = yield* formatVersionOf(metadata);
    const schema = metadata.schemas.find(
      (entry) => entry["schema-id"] === metadata["current-schema-id"],
    );
    if (schema === undefined) {
      return yield* unusable("identity_state schema not found");
    }
    const snapshotId = newSnapshotId(metadata);
    const sequenceNumber = BigInt(lastSequenceOf(metadata)) + 1n;
    const manifestUuid = SecureRandom.uuidV4Unsafe();
    const writerFn = resolver.writer;
    if (writerFn === undefined) {
      return yield* unusable("identity GC needs a writable resolver");
    }
    const newManifests: Manifest[] = [];
    const writtenFiles: string[] = [];
    const skipPriorManifestPaths = new Set<string>();
    for (const affected of planned.affected) {
      skipPriorManifestPaths.add(affected.manifest.manifest_path);
      if (affected.survivors.length === 0) {
        continue;
      }
      const path = `${metadata.location}/metadata/${manifestUuid}-g${String(newManifests.length)}.avro`;
      newManifests.push(
        yield* retainManifest(metadata, writerFn, affected, {
          schema,
          path,
          snapshotId,
          sequenceNumber,
          formatVersion,
        }),
      );
      writtenFiles.push(path);
    }
    const timestampMs = yield* Clock.currentTimeMillis;
    return yield* attempt(() =>
      buildSnapshotUpdate({
        tableUrl: metadata.location,
        metadata,
        resolver,
        snapshotId,
        sequenceNumber,
        manifestUuid,
        timestampMs,
        formatVersion,
        newManifests,
        summary: {
          operation: "delete",
          "deleted-data-files": String(planned.files),
          "deleted-records": String(planned.rows),
        },
        writtenFiles,
        priorManifests: planned.priors,
        skipPriorManifestPaths,
        mergeManifests: false,
      }),
    );
  });

export const dropBuildFiles = (
  catalog: RestCatalog,
  resolver: Resolver,
  keys: ReadonlySet<string>,
) =>
  Effect.gen(function* drop() {
    const idsOf = new Map<string, ReadonlySet<string>>();
    for (let round = 1; ; round += 1) {
      const { metadata } = yield* attempt(() =>
        restCatalogLoadTable(catalog, IDENTITY_TABLE),
      );
      if (Number(metadata["current-snapshot-id"] ?? -1) < 0) {
        const empty: CollectResult = {
          files: 0,
          rows: 0,
          collected: [...keys],
          mixed: [],
        };
        return empty;
      }
      const planned = yield* planDrop(metadata, resolver, keys, idsOf);
      const collected = [...keys].filter((id) => !planned.mixed.has(id));
      const done: CollectResult = {
        files: planned.files,
        rows: planned.rows,
        collected,
        mixed: [...planned.mixed],
      };
      if (planned.files === 0) {
        return done;
      }
      const staged = yield* stageDrop(metadata, resolver, planned);
      const committed = yield* Effect.result(
        attempt(() =>
          restCatalogUpdateTable(catalog, {
            ...IDENTITY_TABLE,
            requirements: staged.requirements,
            updates: staged.updates,
          }),
        ),
      );
      if (Result.isSuccess(committed)) {
        return done;
      }
      const { cause } = committed.failure;
      if (
        round >= COLLECT_ATTEMPTS ||
        !(cause instanceof Error) ||
        !/\b409\b|CommitFailed|conflict/iu.test(cause.message)
      ) {
        return yield* committed.failure;
      }
    }
  });
