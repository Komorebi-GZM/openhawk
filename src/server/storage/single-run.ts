import { Clock, Duration, Effect, Schema } from "effect";

const RUN_STOPS_AFTER = Duration.minutes(14);
const RUN_BLOCKS_FOR = Duration.minutes(15);

export class RunEnded extends Schema.TaggedError<RunEnded>()("RunEnded", {
  message: Schema.String,
}) {}

export interface RunResult {
  readonly overlap: boolean;
}

const outOfTime = new RunEnded({
  message: `the run was stopped after ${Duration.format(RUN_STOPS_AFTER)}`,
});

export const endsInTime = Effect.timeoutOrElse({
  duration: RUN_STOPS_AFTER,
  orElse: () => Effect.fail(outOfTime),
});

export const singleRun = (recordProgress: Effect.Effect<void>) => {
  let current: { readonly startedAt: number } | undefined;
  return <Failure, Requirements>(
    work: (
      stillRunning: Effect.Effect<void, RunEnded>,
    ) => Effect.Effect<void, Failure, Requirements>,
  ): Effect.Effect<RunResult, Failure | RunEnded, Requirements> =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      if (
        current !== undefined &&
        startedAt - current.startedAt < Duration.toMillis(RUN_BLOCKS_FOR)
      ) {
        return { overlap: true };
      }
      const run = { startedAt };
      current = run;
      const stillRunning = Effect.gen(function* () {
        yield* recordProgress;
        const now = yield* Clock.currentTimeMillis;
        const ended =
          current !== run ||
          now - startedAt >= Duration.toMillis(RUN_STOPS_AFTER);
        yield* ended ? Effect.fail(outOfTime) : Effect.void;
      });
      return yield* work(stillRunning).pipe(
        endsInTime,
        Effect.ensuring(
          Effect.sync(() => {
            if (current === run) {
              current = undefined;
            }
          }),
        ),
        Effect.as({ overlap: false }),
      );
    });
};
