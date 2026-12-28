import { Clock, Duration, Effect } from "effect";
import { icebergManifests } from "icebird";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { tableError } from "../../cloud/lake/iceberg.ts";
import { EventErasure, FileStates } from "../../event-erasure/event-erasure.ts";
import type { ErasureFile } from "../../event-erasure/event-erasure.ts";
import type { EventLake } from "./event-files.ts";
import { EventFiles } from "./event-files.ts";

const REWRITES = new Set(["overwrite", "delete"]);

const isWhole = (metadata: TableMetadata) => {
  const { snapshots = [], refs = {}, "snapshot-log": log = [] } = metadata;
  const ordered = snapshots.toSorted(
    (left, right) => left["sequence-number"] - right["sequence-number"],
  );
  const ids = ordered.map((snapshot) => String(snapshot["snapshot-id"]));
  const current = String(metadata["current-snapshot-id"]);
  return (
    ids.at(-1) === current &&
    ordered.at(-1)?.["sequence-number"] === metadata["last-sequence-number"] &&
    Object.keys(refs).join(",") === "main" &&
    String(refs["main"]?.["snapshot-id"]) === current &&
    String(log.at(-1)?.["snapshot-id"]) === current &&
    log.every((entry) => ids.includes(String(entry["snapshot-id"]))) &&
    ordered
      .slice(1)
      .every(
        (snapshot, index) =>
          String(snapshot["parent-snapshot-id"]) === ids[index],
      )
  );
};

const isDue = ({ state }: ErasureFile, before: number) =>
  FileStates.$is("Abandoned")(state) && state.since <= before;

export const listedIn = (metadata: TableMetadata, { resolver }: EventLake) =>
  Effect.gen(function* () {
    const { snapshots = [] } = metadata;
    const oldest = Math.min(
      ...snapshots.map((snapshot) => snapshot["sequence-number"]),
    );
    const listed = new Set<string>();
    for (const snapshot of snapshots) {
      const id = snapshot["snapshot-id"];
      listed.add(snapshot["manifest-list"]);
      if (
        snapshot["sequence-number"] === oldest ||
        String(id) === String(metadata["current-snapshot-id"]) ||
        REWRITES.has(snapshot.summary.operation)
      ) {
        const manifests = yield* Effect.tryPromise({
          try: () =>
            icebergManifests({
              metadata: { ...metadata, "current-snapshot-id": id },
              resolver,
            }),
          catch: tableError("couldn't read the manifests"),
        });
        for (const { url, entries } of manifests) {
          listed.add(url);
          for (const { data_file: file } of entries) {
            listed.add(file.file_path);
          }
        }
      }
    }
    return listed;
  });

export const removeLeftovers = (
  files: readonly ErasureFile[],
  age: Duration.Duration,
) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    const before = (yield* Clock.currentTimeMillis) - Duration.toMillis(age);
    const due = files.filter((file) => isDue(file, before));
    if (due.length === 0) {
      return;
    }
    const lake = yield* (yield* EventFiles).open;
    const first = yield* lake.load;
    const listed = yield* listedIn(first, lake);
    const second = yield* lake.load;
    if (
      second["table-uuid"] !== first["table-uuid"] ||
      second["last-sequence-number"] < first["last-sequence-number"] ||
      !isWhole(first) ||
      !isWhole(second)
    ) {
      yield* Effect.logWarning("leftover files kept, the catalog is unclear");
      return;
    }
    const listedNow = yield* listedIn(second, lake);
    for (const { path } of due) {
      const used = listed.has(path) || listedNow.has(path);
      if (used && path.endsWith(".avro")) {
        yield* erasure.abandon([path]);
        continue;
      }
      const found = used ? undefined : yield* lake.fileAt(path);
      if (found === undefined) {
        yield* erasure.forget(path);
      } else if (
        found.uploaded.getTime() <= before &&
        (yield* erasure.files).some(
          (file) => file.path === path && isDue(file, before),
        )
      ) {
        yield* lake.remove(path);
        yield* erasure.forget(path);
        yield* Effect.logInfo("leftover file removed", { path });
      }
    }
  });
