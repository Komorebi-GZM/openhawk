import { Deferred, Effect, Exit, Fiber } from "effect";

import type { QueryFailure } from "../../db/failure.ts";
import { QuerySlots } from "../../query-slots/query-slots.ts";
import type { Lane, SlotPool } from "../../query-slots/query-slots.ts";

export const contend = <Value = void, Failure = never, Requires = never>(
  pool: SlotPool,
  projects: readonly number[],
  whileHeld?: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.gen(function* () {
    const slots = yield* QuerySlots;
    const open = yield* Deferred.make<void>();
    const admitted: number[] = [];
    const refused: string[] = [];
    const callers = yield* Effect.forEach(projects, (projectId) =>
      Effect.forkChild(
        slots
          .within(
            pool,
            projectId,
            Effect.suspend(() => {
              admitted.push(projectId);
              return Deferred.await(open);
            }),
          )
          .pipe(
            Effect.catchTag("SlotsBusy", ({ full }) =>
              Effect.sync(() => refused.push(full)),
            ),
          ),
      ),
    );
    while (admitted.length + refused.length < projects.length) {
      yield* Effect.sleep(5);
    }
    const settled = {
      admitted: admitted.toSorted((left, right) => left - right),
      refused: [...refused],
    };
    const during = yield* whileHeld ?? Effect.void;
    yield* Deferred.done(open, Exit.void);
    yield* Effect.forEach(callers, Fiber.join);
    return { ...settled, during };
  }).pipe(Effect.timeout(10_000));

export const leasing = (lane: Lane, projectId: number) =>
  Effect.gen(function* () {
    const slots = yield* QuerySlots;
    const started = yield* Deferred.make<boolean, QueryFailure>();
    const open = yield* Deferred.make<void>();
    const reading = yield* Effect.forkScoped(
      slots
        .leased(
          lane,
          projectId,
          Effect.andThen(Deferred.succeed(started, true), Deferred.await(open)),
        )
        .pipe(
          Effect.catchTag("SlotsBusy", () => Deferred.succeed(started, false)),
          Effect.onError((cause) => Deferred.failCause(started, cause)),
        ),
    );
    return {
      admitted: yield* Deferred.await(started),
      finish: Effect.andThen(
        Deferred.done(open, Exit.void),
        Fiber.join(reading),
      ),
    };
  });

export const leasingAll = (lane: Lane, projectId: number, count: number) =>
  Effect.map(
    Effect.all(
      Array.from({ length: count }, () => leasing(lane, projectId)),
      { concurrency: "unbounded" },
    ),
    (all) => ({
      admitted: all.filter(({ admitted }) => admitted).length,
      finish: Effect.forEach(all, ({ finish }) => finish),
    }),
  );
