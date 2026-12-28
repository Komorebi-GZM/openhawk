import { Data, Effect } from "effect";

import { housekeepingStub } from "../../fold/fold-stub.ts";
import type { FoldNamespace } from "../../fold/fold-stub.ts";
import type { RunResult } from "../../server/storage/single-run.ts";

class HousekeepingFailed extends Data.TaggedError("HousekeepingFailed")<{
  readonly message: string;
}> {}

interface HousekeepingObject {
  housekeep: (at: Date) => Promise<RunResult>;
}

export const housekeepingThroughObject = <Id>(
  namespace: FoldNamespace<Id, HousekeepingObject> | undefined,
  at: Date,
) =>
  Effect.gen(function* () {
    if (namespace === undefined) {
      return yield* new HousekeepingFailed({
        message:
          "The BASIN_FOLD Durable Object binding is missing: housekeeping runs only there",
      });
    }
    const { overlap } = yield* Effect.tryPromise({
      try: () => housekeepingStub(namespace).housekeep(at),
      catch: (cause) =>
        new HousekeepingFailed({
          message: `Housekeeping failed: ${String(cause)}`,
        }),
    });
    return yield* overlap
      ? Effect.logWarning("housekeeping skipped: another run is still going")
      : Effect.void;
  });
