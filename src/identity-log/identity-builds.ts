import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import type { BlockedFold } from "../fold/fold.ts";

export interface DeltaThresholds {
  readonly rows: number;
  readonly bytes: number;
  readonly files: number;
  readonly ageMs?: number;
}

export interface Pending {
  readonly id: string;
  readonly batch: number;
  readonly rows: number;
  readonly checksum: number;
  readonly aliases: number;
  readonly published: number;
  readonly files: number;
  readonly bytes: number;
  readonly ageMs: number;
}

export interface Pointer {
  readonly head: number;
  readonly published: number;
  readonly buildId: string | null;
  readonly batch: number;
  readonly claimed: number;
  readonly rows: number;
  readonly checksum: number;
  readonly baseRows: number;
  readonly baseAgeMs: number | null;
  readonly deltaFiles: number;
  readonly deltaBytes: number;
  readonly leased: boolean;
  readonly pending: Pending | undefined;
}

export const PointerRow = Schema.Struct({
  head: Schema.Finite,
  published: Schema.Finite,
  buildId: Schema.NullOr(Schema.String),
  batch: Schema.Finite,
  claimed: Schema.Finite,
  rows: Schema.Finite,
  checksum: Schema.Finite,
  baseRows: Schema.Finite,
  baseAgeMs: Schema.NullOr(Schema.Finite),
  deltaFiles: Schema.Finite,
  deltaBytes: Schema.Finite,
  leased: Schema.BooleanFromBit,
  pendingId: Schema.NullOr(Schema.String),
  pendingBatch: Schema.Finite,
  pendingRows: Schema.Finite,
  pendingChecksum: Schema.Finite,
  pendingAliases: Schema.Finite,
  pendingPublished: Schema.Finite,
  pendingFiles: Schema.Finite,
  pendingBytes: Schema.Finite,
  pendingAgeMs: Schema.NullOr(Schema.Finite),
});

export const pointerOf = (row: typeof PointerRow.Type): Pointer => ({
  head: row.head,
  published: row.published,
  buildId: row.buildId,
  batch: row.batch,
  claimed: row.claimed,
  rows: row.rows,
  checksum: row.checksum,
  baseRows: row.baseRows,
  baseAgeMs: row.baseAgeMs,
  deltaFiles: row.deltaFiles,
  deltaBytes: row.deltaBytes,
  leased: row.leased,
  pending:
    row.pendingId === null
      ? undefined
      : {
          id: row.pendingId,
          batch: row.pendingBatch,
          rows: row.pendingRows,
          checksum: row.pendingChecksum,
          aliases: row.pendingAliases,
          published: row.pendingPublished,
          files: row.pendingFiles,
          bytes: row.pendingBytes,
          ageMs: row.pendingAgeMs ?? 0,
        },
});

export const RetiredBuild = Schema.Struct({
  projectId: Schema.Finite,
  buildId: Schema.String,
});
export type RetiredBuild = typeof RetiredBuild.Type;

export const IDENTITY_STATUS_ID = 2;

export interface IdentityFailure {
  readonly projectId: number | null;
  readonly error: string;
}

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class IdentityBuilds extends Context.Service<
  IdentityBuilds,
  {
    readonly lakeCheck?: {
      readonly due: (
        minute: number,
        recheckMs: number,
      ) => Answer<readonly number[]>;
      readonly found: (projectId: number, buildId: string) => Answer<void>;
      readonly suspect: (projectId: number, pointer: Pointer) => Answer<void>;
      readonly forget: (
        projectId: number,
        pointer: Pointer,
        recheckMs: number,
      ) => Answer<boolean>;
    };
    readonly behind: (limit: number) => Answer<readonly number[]>;
    readonly compactable: (
      soft: DeltaThresholds,
      limit: number,
    ) => Answer<readonly number[]>;
    readonly pointer: (projectId: number) => Answer<Pointer | undefined>;
    readonly claimBatch: (
      projectId: number,
      pointer: Pointer,
    ) => Answer<boolean>;
    readonly recordPending: (
      projectId: number,
      pointer: Pointer,
      pending: Omit<Pending, "ageMs">,
    ) => Answer<boolean>;
    readonly dropPending: (projectId: number, pending: Pending) => Answer<void>;
    readonly promote: (projectId: number, pending: Pending) => Answer<boolean>;
    readonly collectable: (options: {
      readonly graceMs: number;
      readonly limit: number;
      readonly projectId: number | undefined;
    }) => Answer<readonly RetiredBuild[]>;
    readonly markCollected: (build: RetiredBuild) => Answer<void>;
    readonly dropOldPins: Answer<void>;
    readonly recordFailure: (
      failure: IdentityFailure,
    ) => Answer<BlockedFold | null>;
    readonly clearFailure: (runFailed: boolean) => Answer<BlockedFold | null>;
  }
>()("openhawk/IdentityBuilds") {}
