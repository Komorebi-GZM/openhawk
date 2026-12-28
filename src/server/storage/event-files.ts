import { Context, Data } from "effect";
import type { Effect } from "effect";
import type { buildSnapshotUpdate } from "icebird/src/write/snapshot.js";

import type {
  LakeTableError,
  Resolver,
  TableMetadata,
} from "../../cloud/lake/iceberg.ts";
import type { Compaction } from "./lake-upkeep.ts";

export type StagedUpdate = Awaited<ReturnType<typeof buildSnapshotUpdate>>;

export class CommitConflict extends Data.TaggedError("CommitConflict")<{
  readonly cause: unknown;
}> {}

export interface StoredFile {
  readonly path: string;
  readonly size: number;
  readonly uploaded: Date;
}

export interface FileUpload {
  readonly part: (bytes: Uint8Array) => Effect.Effect<void, LakeTableError>;
  readonly complete: Effect.Effect<void, LakeTableError>;
  readonly abort: Effect.Effect<void>;
}

export interface EventLake {
  readonly resolver: Resolver;
  readonly load: Effect.Effect<TableMetadata, LakeTableError>;
  readonly merging: Effect.Effect<Compaction | undefined>;
  readonly commit: (
    staged: StagedUpdate,
  ) => Effect.Effect<void, LakeTableError | CommitConflict>;
  readonly read: (
    path: string,
    offset: number,
    length: number,
  ) => Effect.Effect<ArrayBuffer, LakeTableError>;
  readonly upload: (path: string) => Effect.Effect<FileUpload, LakeTableError>;
  readonly fileAt: (
    path: string,
  ) => Effect.Effect<StoredFile | undefined, LakeTableError>;
  readonly remove: (path: string) => Effect.Effect<void, LakeTableError>;
  readonly list: (
    folder: string,
  ) => Effect.Effect<readonly StoredFile[], LakeTableError>;
}

export class EventFiles extends Context.Service<
  EventFiles,
  { readonly open: Effect.Effect<EventLake, LakeTableError> }
>()("openhawk/EventFiles") {}
