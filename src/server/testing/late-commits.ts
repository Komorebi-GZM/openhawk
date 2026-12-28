import { Effect } from "effect";
import { icebergManifests } from "icebird";
import { applyUpdates } from "icebird/src/write/commit.js";
import { icebergStageRewrite } from "icebird/src/write/rewrite.js";
import {
  buildSnapshotUpdate,
  loadPriorManifests,
} from "icebird/src/write/snapshot.js";
import {
  newSnapshotId,
  prepareAppend,
  stageSnapshotForAppend,
} from "icebird/src/write/stage.js";

import { CommitConflict } from "../storage/event-files.ts";
import type { eventLake, SentEvent } from "./event-lake.ts";
import { recordOf } from "./event-lake.ts";

type Lake = ReturnType<typeof eventLake>;

export interface LateCommit {
  readonly paths: readonly string[];
  readonly commit: Effect.Effect<void, CommitConflict>;
}

const dataFilesOf = (lake: Lake, written: readonly string[]) =>
  lake
    .paths()
    .filter(
      (key) =>
        key.endsWith(".parquet") && written.some((path) => path.endsWith(key)),
    );

export const lateUpload = (lake: Lake, events: readonly SentEvent[]) =>
  Effect.gen(function* () {
    const metadata = lake.metadata();
    const tableUrl = metadata.location;
    const resolver = lake.cloudflare;
    const prepared = yield* Effect.promise(() =>
      prepareAppend({
        tableUrl,
        metadata,
        records: events.map((event, index) => recordOf(event, index)),
        resolver,
      }),
    );
    const upload: LateCommit = {
      paths: dataFilesOf(lake, prepared.writtenFiles),
      commit: Effect.gen(function* () {
        const { updates } = yield* Effect.promise(() =>
          stageSnapshotForAppend({
            tableUrl,
            metadata: lake.metadata(),
            prepared,
            resolver,
          }),
        );
        lake.change((now) => applyUpdates(now, updates));
      }),
    };
    return upload;
  });

export const lateMerge = (lake: Lake) =>
  Effect.gen(function* () {
    const before = lake.metadata();
    const tableUrl = before.location;
    const resolver = lake.cloudflare;
    const sources = (yield* lake.live).map((file) => file.file_path);
    const staged = yield* Effect.promise(() =>
      icebergStageRewrite({ tableUrl, metadata: before, resolver }),
    );
    const { snapshot } = staged;
    const written = (yield* Effect.promise(() =>
      loadPriorManifests(applyUpdates(before, staged.updates), resolver),
    )).filter(
      ({ added_snapshot_id: id }) =>
        String(id) === String(snapshot["snapshot-id"]),
    );
    const merge: LateCommit = {
      paths: dataFilesOf(lake, staged.writtenFiles),
      commit: Effect.gen(function* () {
        const metadata = lake.metadata();
        const listed = yield* Effect.promise(() =>
          icebergManifests({ metadata, resolver }),
        );
        const replaced = listed
          .map(({ url, entries }) => ({
            url,
            files: entries
              .filter(({ status }) => status !== 2)
              .map((entry) => entry.data_file.file_path),
          }))
          .filter(({ files }) => files.some((path) => sources.includes(path)));
        const found = replaced.flatMap(({ files }) => files);
        yield* found.length === sources.length &&
        found.every((path) => sources.includes(path))
          ? Effect.void
          : new CommitConflict({ cause: "a merged file is gone" });
        const sequenceNumber = BigInt(metadata["last-sequence-number"]) + 1n;
        const { updates } = yield* Effect.promise(() =>
          buildSnapshotUpdate({
            tableUrl,
            metadata,
            resolver,
            snapshotId: newSnapshotId(metadata),
            sequenceNumber,
            manifestUuid: crypto.randomUUID(),
            timestampMs: Date.now(),
            formatVersion: 2,
            newManifests: written.map((manifest) =>
              Object.assign(manifest, {
                sequence_number: sequenceNumber,
                min_sequence_number: sequenceNumber,
              }),
            ),
            summary: snapshot.summary,
            writtenFiles: [],
            skipPriorManifestPaths: new Set(replaced.map(({ url }) => url)),
            mergeManifests: false,
          }),
        );
        lake.change((now) => applyUpdates(now, updates));
      }),
    };
    return merge;
  });
