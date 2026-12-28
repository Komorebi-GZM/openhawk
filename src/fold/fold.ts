import { Context, Data, Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import type { Position } from "../server/storage/basin-page.ts";
import type { QueuedSession } from "../server/storage/replay-erasures.ts";
import type { FoldPage } from "./page.ts";

export const BLOCKS_PER_DELETE = 10_000;

export interface Quarantined {
  readonly projectId: number;
  readonly rows: number;
  readonly sqlstate: string | null;
  readonly error: string;
}

export type FoldOutcome =
  | { readonly _tag: "Applied"; readonly quarantined: readonly Quarantined[] }
  | { readonly _tag: "CursorMoved" };

interface Lane {
  readonly projectId: number;
  readonly position: Position;
}

export interface Positions {
  readonly cursor: Position | null;
  readonly lanes: readonly Lane[];
  readonly deleted: readonly number[];
}

export class FoldFailed extends Data.TaggedError("FoldFailed")<{
  readonly state: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const isDataFailure = ({ state }: FoldFailed): boolean =>
  /^(?:22|23|OH|P0001)/u.test(state);

export interface BlockedFold {
  readonly failures: number;
  readonly blockedSince: Date;
}

export interface QuarantineTotals {
  readonly pages: number;
  readonly projects: number;
  readonly rows: number;
  readonly since: Date | null;
}

export interface DeleteFlags {
  readonly deleteEvents: boolean;
  readonly deleteRecordings: boolean;
  readonly keepPerson: boolean;
}

interface OfProject {
  readonly projectId: number;
}

interface OfSessions extends OfProject {
  readonly sessionIds: readonly string[];
}

interface Commands {
  DeletePersons: {
    readonly input: OfProject & {
      readonly target:
        | { readonly personIds: readonly string[] }
        | { readonly distinctIds: readonly string[] };
      readonly flags: DeleteFlags;
    };
    readonly result: {
      readonly found: number;
      readonly sessions: readonly QueuedSession[];
    };
  };
  DeleteRecordings: {
    readonly input: OfSessions;
    readonly result: readonly QueuedSession[];
  };
  ExpireRecordings: {
    readonly input: OfSessions & { readonly now: string };
    readonly result: readonly QueuedSession[];
  };
  ReassignGroup: {
    readonly input: OfProject & {
      readonly index: number;
      readonly from: string;
      readonly to: string;
    };
    readonly result: "Reassigned" | "ProjectUnavailable" | "NotCurrent";
  };
  AdvanceRetention: {
    readonly input: OfProject & { readonly now: string };
    readonly result: void;
  };
  FenceDeletedProject: { readonly input: OfProject; readonly result: boolean };
  RotateReceipts: {
    readonly input: { readonly behind: boolean };
    readonly result: boolean;
  };
}

export type CommandTag = keyof Commands;
export type FoldCommand<Tag extends CommandTag = CommandTag> = {
  [Key in Tag]: { readonly _tag: Key } & Commands[Key]["input"];
}[Tag];
export type CommandResult<Tag extends CommandTag> = Commands[Tag]["result"];

export type CommandHandlers<Failure> = {
  readonly [Tag in CommandTag]: (
    command: FoldCommand<Tag>,
  ) => Effect.Effect<CommandResult<Tag>, Failure>;
};

export class Fold extends Context.Service<
  Fold,
  {
    readonly applyPage: (
      page: FoldPage,
    ) => Effect.Effect<FoldOutcome, FoldFailed>;
    readonly apply: <Tag extends CommandTag>(
      command: FoldCommand<Tag>,
    ) => Effect.Effect<CommandResult<Tag>, QueryFailure>;
  }
>()("openhawk/Fold") {}

export const applyWith =
  <Failure>(handlers: CommandHandlers<Failure>) =>
  <Tag extends CommandTag>(
    command: FoldCommand<Tag>,
  ): Effect.Effect<CommandResult<Tag>, Failure> => {
    const { _tag: tag } = command;
    const handler: CommandHandlers<Failure>[Tag] = handlers[tag];
    return handler(command);
  };

export class FoldStatus extends Context.Service<
  FoldStatus,
  {
    readonly positions: Effect.Effect<Positions, QueryFailure>;
    readonly dropDeletedLanes: Effect.Effect<void, QueryFailure>;
    readonly failuresAt: (
      cursor: Position | null,
      lane?: number,
    ) => Effect.Effect<number, QueryFailure>;
    readonly block: (
      error: string,
      lane?: number,
    ) => Effect.Effect<
      (BlockedFold & { readonly cursor: Position | null }) | null,
      QueryFailure
    >;
    readonly unblock: Effect.Effect<BlockedFold | null, QueryFailure>;
    readonly quarantined: Effect.Effect<QuarantineTotals | null, QueryFailure>;
  }
>()("openhawk/FoldStatus") {}

export const noteSkippedMerges = (count: number) =>
  Effect.when(
    Effect.logWarning("fold skipped merges of people with too many IDs", {
      count,
    }),
    Effect.succeed(count > 0),
  );
