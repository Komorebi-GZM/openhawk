import { Data, Effect } from "effect";
import { parquetMetadataAsync } from "hyparquet";
import type { FileMetaData } from "hyparquet";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import type { Position } from "./basin-page.ts";
import { appendedFiles, pendingSnapshots, read } from "./basin-snapshots.ts";
import type { LakeTable } from "./event-tables.ts";

const SNAPSHOTS_AT_ONCE = 6;

class OthersFound extends Data.TaggedError("OthersFound") {}

const holdsOnly = ({ row_groups: groups }: FileMetaData, projectId: number) =>
  groups.every(({ columns }) => {
    const statistics = columns.find(
      ({ meta_data: meta }) => meta?.path_in_schema[0] === "project_id",
    )?.meta_data?.statistics;
    return (
      Number(statistics?.min_value) === projectId &&
      Number(statistics?.max_value) === projectId
    );
  });

export const othersWait = (
  { resolver }: Pick<LakeTable, "resolver">,
  metadata: TableMetadata,
  position: Position,
  projectId: number,
) =>
  Effect.gen(function* () {
    const pending = yield* Effect.fromResult(
      pendingSnapshots(metadata, position),
    );
    yield* Effect.forEach(
      pending,
      (snapshot) =>
        Effect.gen(function* () {
          const files = yield* appendedFiles({ resolver }, metadata, snapshot);
          for (const { file_path: path, file_size_in_bytes: size } of files) {
            const file = yield* read(() =>
              Promise.resolve(resolver.reader(path, Number(size))),
            );
            const footer = yield* read(() => parquetMetadataAsync(file));
            yield* holdsOnly(footer, projectId)
              ? Effect.void
              : new OthersFound();
          }
        }),
      { concurrency: SNAPSHOTS_AT_ONCE, discard: true },
    );
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.match({ onFailure: () => true, onSuccess: () => false }),
  );
