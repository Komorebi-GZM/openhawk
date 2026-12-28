import { Clock, Effect } from "effect";

import { ApiError, amended } from "../api/errors.ts";
import { ReadDeadline } from "../storage/event-query.ts";
import { SqlDeadlineMs } from "./config.ts";

export const RESPONSE_BYTES = 16 * 1024 * 1024;

const queryTimeout = (duration: number) =>
  new ApiError({
    status: 504,
    type: "server_error",
    code: "query_timeout",
    attr: "query",
    detail: `The query took longer than ${duration / 1000} seconds. Narrow the time range or aggregate more.`,
  });

const RETRY_UNAVAILABLE_SECONDS = 5;

const withRetryAfter = <Failure>(error: Failure): Failure | ApiError =>
  error instanceof ApiError &&
  error.status === 503 &&
  error.retryAfterSeconds === undefined
    ? amended(error, { retryAfterSeconds: RETRY_UNAVAILABLE_SECONDS })
    : error;

export const withinDeadline = <Value, Failure, Requirements>(
  run: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const duration = yield* SqlDeadlineMs;
    const deadline = (yield* Clock.currentTimeMillis) + duration;
    return yield* run.pipe(
      Effect.provideService(ReadDeadline, deadline),
      Effect.timeoutOrElse({
        duration,
        orElse: () => Effect.fail(queryTimeout(duration)),
      }),
      Effect.mapError(withRetryAfter),
    );
  });
