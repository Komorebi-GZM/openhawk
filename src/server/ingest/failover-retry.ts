import { Duration, Effect, Schedule } from "effect";

import { isTransientConnection } from "../../db/outage.ts";

export const PRIMARY_FAILOVER = Duration.seconds(3);
export const RECONNECT_SPACING = Duration.millis(250);

const throughFailover = Schedule.spaced(RECONNECT_SPACING).pipe(
  Schedule.jittered,
  Schedule.upTo({ duration: PRIMARY_FAILOVER }),
);

export const retryThroughFailover = <Value, Failure, Requires>(
  read: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.retry(read, {
    schedule: throughFailover,
    while: isTransientConnection,
  });
