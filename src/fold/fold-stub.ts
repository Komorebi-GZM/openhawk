import { Effect, Layer, Schema } from "effect";
import { ConnectionError, SqlError, UnknownError } from "effect/sql/SqlError";

import type { QueryFailure } from "../db/failure.ts";
import { applyWith, Fold, FoldFailed } from "./fold.ts";
import type { CommandHandlers, CommandResult, FoldCommand } from "./fold.ts";

const FOLD_OBJECT_NAME = "fold-v1";
const HOUSEKEEPING_OBJECT_NAME = "housekeeping-v1";
const ERASER_OBJECT_NAME = "event-eraser-v1";
const FOLD_LOCATION_HINT = "enam";

export type CommandReply =
  | { readonly ok: true; readonly result: CommandResult<FoldCommand["_tag"]> }
  | {
      readonly ok: false;
      readonly unreachable: boolean;
      readonly message: string;
    };

export interface FoldNamespace<Id, Stub> {
  idFromName: (name: string) => Id;
  get: (id: Id, options: { locationHint: typeof FOLD_LOCATION_HINT }) => Stub;
}

export type CommandObject = Pick<
  { apply: (command: FoldCommand) => Promise<CommandReply> },
  "apply"
>;

const stubNamed =
  (name: string) =>
  <Id, Stub>(namespace: FoldNamespace<Id, Stub>) =>
    namespace.get(namespace.idFromName(name), {
      locationHint: FOLD_LOCATION_HINT,
    });

export const foldStub = stubNamed(FOLD_OBJECT_NAME);
export const housekeepingStub = stubNamed(HOUSEKEEPING_OBJECT_NAME);
export const eraserStub = stubNamed(ERASER_OBJECT_NAME);

const Queued = Schema.Array(
  Schema.Struct({
    projectId: Schema.Finite,
    sessionId: Schema.String,
    generation: Schema.Finite,
  }),
);
const Deleted = Schema.Struct({ found: Schema.Finite, sessions: Queued });

const failed = (
  { unreachable }: { readonly unreachable: boolean },
  message: string,
  cause: unknown,
) =>
  new SqlError({
    reason: unreachable
      ? new ConnectionError({ cause, message })
      : new UnknownError({ cause, message }),
  });

export const FoldThroughObject = (
  object: () => CommandObject,
): Layer.Layer<Fold> => {
  const send =
    <Result, Encoded>(result: Schema.Codec<Result, Encoded>) =>
    (command: FoldCommand): Effect.Effect<Result, QueryFailure> =>
      Effect.gen(function* () {
        const reply = yield* Effect.tryPromise({
          try: () => object().apply(command),
          catch: (cause) =>
            failed({ unreachable: true }, "BasinFold call failed", cause),
        });
        if (!reply.ok) {
          return yield* failed(reply, reply.message, reply.message);
        }
        return yield* Schema.decodeUnknownEffect(result)(reply.result);
      });
  const handlers: CommandHandlers<QueryFailure> = {
    DeletePersons: send(Deleted),
    DeleteRecordings: send(Queued),
    ExpireRecordings: send(Queued),
    ReassignGroup: send(
      Schema.Literals(["Reassigned", "ProjectUnavailable", "NotCurrent"]),
    ),
    AdvanceRetention: send(Schema.Void),
    FenceDeletedProject: send(Schema.Boolean),
    RotateReceipts: send(Schema.Boolean),
  };
  return Layer.succeed(Fold, {
    applyPage: () =>
      Effect.fail(
        new FoldFailed({
          state: "no SQLSTATE",
          message: "Pages fold only inside the fold object",
        }),
      ),
    apply: applyWith(handlers),
  });
};
