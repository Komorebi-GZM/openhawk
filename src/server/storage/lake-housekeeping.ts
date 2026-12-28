import { Cause, Effect, Layer, Result } from "effect";

import type { FoldStatus } from "../../fold/fold.ts";
import { erasingPaused } from "./erasing-pause.ts";
import { EventTables } from "./event-tables.ts";
import type { FoldLag } from "./fold-lag.ts";
import { readFoldLag, receiptsWait, unreadLag } from "./fold-lag.ts";
import { EXPIRATION_GUARD, ensureLakeMaintenance } from "./lake-maintenance.ts";
import { LakeUpkeep, UpkeepFailed } from "./lake-upkeep.ts";
import type { RunEnded } from "./single-run.ts";

type FoldDatabase<Failure> = Result.Result<
  Layer.Layer<FoldStatus, Failure>,
  { readonly message: string }
>;

const lagIn = <Failure>(database: FoldDatabase<Failure>) =>
  Result.isFailure(database)
    ? Effect.succeed(unreadLag(database.failure.message))
    : Effect.scoped(
        Effect.flatMap(Layer.build(database.success), (services) =>
          Effect.provideContext(
            Effect.flatMap(EventTables, ({ events }) =>
              readFoldLag(Effect.flatMap(events, (table) => table.load)),
            ),
            services,
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed(unreadLag(String(Cause.squash(cause)))),
        ),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.succeed(
              unreadLag("the fold lag was not read within 10 seconds"),
            ),
        }),
      );

const pausedLag = (reason: string): FoldLag => ({ kind: "paused", reason });

const pause = Effect.match(erasingPaused, {
  onFailure: ({ message }) => pausedLag(message),
  onSuccess: (paused) =>
    paused ? pausedLag("PAUSE_ERASING is true") : undefined,
});

export const maintainLakeInHousekeeping = <Failure>(
  database: FoldDatabase<Failure>,
) =>
  Effect.gen(function* () {
    const lag = yield* lagIn(database);
    yield* Effect.gen(function* () {
      const upkeep = yield* LakeUpkeep;
      const held = (yield* pause) ?? lag;
      yield* ensureLakeMaintenance(upkeep, held, EXPIRATION_GUARD);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("lake maintenance not applied", Cause.pretty(cause)),
      ),
    );
    return { behind: receiptsWait(lag) };
  });

export const whileRunning = (
  upkeep: LakeUpkeep["Service"],
  stillRunning: Effect.Effect<void, RunEnded>,
): LakeUpkeep["Service"] => {
  const confirmed = Effect.mapError(
    stillRunning,
    ({ message }) => new UpkeepFailed({ message }),
  );
  return {
    ...upkeep,
    write: (place, config) =>
      Effect.andThen(confirmed, upkeep.write(place, config)),
    storeCredential: Effect.andThen(confirmed, upkeep.storeCredential),
  };
};
