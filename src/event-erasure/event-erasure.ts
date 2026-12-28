import { Context, Data, Schema } from "effect";
import type { Effect, Option } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const RUN_ID = 1;
export const REOPENED_AT_ONCE = 1000;

export const ErasureRun = Schema.Struct({
  id: Schema.String,
  sourcePath: Schema.NullOr(Schema.String),
  sourceToken: Schema.NullOr(Schema.String),
  cleanSequence: Schema.NullOr(Schema.Finite),
});
export type ErasureRun = typeof ErasureRun.Type;

export const ErasedPerson = Schema.Struct({
  projectId: Schema.Finite,
  distinctId: Schema.String,
  through: Schema.String,
});
export type ErasedPerson = typeof ErasedPerson.Type;

export interface ArrivedEvent {
  readonly projectId: number;
  readonly distinctId: string;
  readonly receivedAt: string;
}

export const Covered = Schema.Struct({
  through: Timestamp,
});
export type Covered = typeof Covered.Type;

export const DeletedProject = Schema.Struct({ id: Schema.Finite });

const Counts = Schema.Record(Schema.String, Schema.BigIntFromString);
const Bounds = Schema.Record(Schema.String, Schema.Uint8ArrayFromBase64);

const WrittenSlice = Schema.Struct({
  to: Schema.Finite,
  kept: Schema.Finite,
  size: Schema.Finite,
  stats: Schema.Struct({
    value_counts: Counts,
    null_value_counts: Counts,
    nan_value_counts: Counts,
    lower_bounds: Bounds,
    upper_bounds: Bounds,
  }),
});
export type WrittenSlice = typeof WrittenSlice.Type;

const Content = { size: Schema.Finite, uploaded: Schema.Finite };

const State = Schema.Union([
  Schema.TaggedStruct("Unread", Content),
  Schema.TaggedStruct("Read", {
    ...Content,
    projects: Schema.Array(Schema.Finite),
    rewritten: Schema.Boolean,
  }),
  Schema.TaggedStruct("Abandoned", { since: Schema.Finite }),
  Schema.TaggedStruct("Slice", {
    token: Schema.String,
    source: Schema.String,
    sourceSize: Schema.Finite,
    from: Schema.Finite,
    written: Schema.NullOr(WrittenSlice),
  }),
]);
export const FileState = Schema.fromJsonString(State);
export type FileState = typeof FileState.Type;

export const FileStates = Data.taggedEnum<FileState>();

export const encodeState = Schema.encodeSync(FileState);

export const ErasureFile = Schema.Struct({
  path: Schema.String,
  state: FileState,
});
export type ErasureFile = typeof ErasureFile.Type;

export const rowsOf = (files: readonly ErasureFile[]) =>
  JSON.stringify(
    files.map(({ path, state }) => ({ path, state: encodeState(state) })),
  );

export const EventDeletion = Schema.Struct({
  personId: Schema.String,
  createdAt: Timestamp,
  deleteVerifiedAt: Schema.NullOr(Timestamp),
});

export type Slice = Extract<FileState, { readonly _tag: "Slice" }>;

export const DELETION_STATUSES = ["all", "completed", "pending"] as const;

export interface DeletionFilter {
  readonly projectId: number;
  readonly status: (typeof DELETION_STATUSES)[number];
  readonly personId: string | undefined;
}

export interface RunTerms {
  readonly everyMs: number;
  readonly settleMs: number;
}

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class EventErasure extends Context.Service<
  EventErasure,
  {
    readonly run: (terms: RunTerms) => Answer<Option.Option<ErasureRun>>;
    readonly covered: Answer<Option.Option<Covered>>;
    readonly reopen: (events: readonly ArrivedEvent[]) => Answer<void>;
    readonly erased: Answer<{
      readonly people: readonly ErasedPerson[];
      readonly projects: readonly number[];
    }>;
    readonly files: Answer<readonly ErasureFile[]>;
    readonly unread: (limit: number) => Answer<readonly ErasureFile[]>;
    readonly found: Answer<readonly ErasureFile[]>;
    readonly list: (
      run: ErasureRun,
      files: readonly ErasureFile[],
    ) => Answer<void>;
    readonly markRead: (
      run: ErasureRun,
      files: readonly ErasureFile[],
      events: readonly ArrivedEvent[],
    ) => Answer<void>;
    readonly begin: (path: string, slice: Slice) => Answer<void>;
    readonly complete: (path: string, slice: Slice) => Answer<void>;
    readonly forget: (path: string) => Answer<void>;
    readonly take: (
      run: ErasureRun,
      path: string,
      token: string,
    ) => Answer<void>;
    readonly abandon: (paths: readonly string[]) => Answer<void>;
    readonly release: (token: string) => Answer<void>;
    readonly swapped: (token: string) => Answer<void>;
    readonly settle: (run: ErasureRun, sequence: number) => Answer<void>;
    readonly finish: (
      run: ErasureRun,
      blocked: readonly number[],
    ) => Answer<void>;
    readonly deletions: (
      filter: DeletionFilter & {
        readonly limit: number;
        readonly offset: number;
      },
    ) => Answer<readonly (typeof EventDeletion.Type)[]>;
    readonly countDeletions: (filter: DeletionFilter) => Answer<number>;
  }
>()("openhawk/EventErasure") {}
