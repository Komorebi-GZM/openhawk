import { Duration, Effect } from "effect";
import type { Clock } from "effect";
import { TestClock } from "effect/testing";

const sleepersWithin = (millis: number) =>
  TestClock.testClockWith((clock) =>
    Effect.sync(() => {
      const { timestamp, sleeps } = clock.stateUnsafe();
      return sleeps.filter(([deadline]) => deadline <= timestamp + millis)
        .length;
    }),
  );

const sleepingWithin = (millis: number, count: number): Effect.Effect<void> =>
  Effect.asVoid(
    Effect.repeat(Effect.andThen(Effect.yieldNow, sleepersWithin(millis)), {
      until: (sleeping) => sleeping >= count,
    }),
  );

export const whenSleeping = (count: number): Effect.Effect<void> =>
  sleepingWithin(Number.POSITIVE_INFINITY, count);

export const adjustWhenSleeping = (
  duration: Duration.Input,
): Effect.Effect<void> => {
  const millis = Duration.toMillis(Duration.fromInputUnsafe(duration));
  return Effect.andThen(sleepingWithin(millis, 1), TestClock.adjust(duration));
};

export const lateBy = (
  clock: Clock.Clock,
  millis: () => number,
): Clock.Clock => ({
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + millis(),
  currentTimeMillis: Effect.map(
    clock.currentTimeMillis,
    (now) => now + millis(),
  ),
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
  currentTimeNanos: clock.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  sleep: (duration) => clock.sleep(duration),
});
