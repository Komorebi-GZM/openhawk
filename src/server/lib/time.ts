import { Clock, DateTime, Effect } from "effect";

export const isoAt = (millis: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(millis));

export const postHogIsoAt = (millis: number): string => {
  const text = isoAt(millis);
  const seconds = text.slice(0, 19);
  const fraction = text.slice(20, 23);
  return fraction === "000" ? `${seconds}Z` : `${seconds}.${fraction}000Z`;
};

export const clockAtLeast =
  (earliest: () => number) =>
  <Value, Failure, Requires>(read: Effect.Effect<Value, Failure, Requires>) =>
    Clock.clockWith((clock) => {
      const millis = () =>
        Math.max(clock.currentTimeMillisUnsafe(), earliest());
      return Effect.provideService(read, Clock.Clock, {
        currentTimeMillisUnsafe: millis,
        currentTimeMillis: Effect.sync(millis),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
      });
    });
