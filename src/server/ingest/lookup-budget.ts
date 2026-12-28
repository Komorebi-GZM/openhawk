import { Effect, Fiber, Schedule } from "effect";

import { KeepAlive } from "../http/request-services.ts";
import { PipelineError } from "./event-sink.ts";

export const unavailable = (reason: "timeout" | "error" = "error") =>
  new PipelineError({ status: 503, stage: "lookup", reason });
export const budgetMs = 1500;
const abandon = (reading: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    if (reading.pollUnsafe() !== undefined) {
      return;
    }
    const keepAlive = yield* KeepAlive;
    reading.interruptUnsafe();
    keepAlive(Effect.runPromise(Fiber.await(reading)));
  });
export const timedAuthority = <Value, Failure, Requires>(
  read: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.suspend(() => {
    const start = performance.now();
    return Effect.acquireUseRelease(
      Effect.forkDetach(read, { startImmediately: true }),
      (reading) =>
        Fiber.join(reading).pipe(
          Effect.interruptible,
          Effect.timeout(budgetMs),
        ),
      abandon,
    ).pipe(
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(unavailable("timeout")),
      ),
      Effect.flatMap((value) => {
        const elapsed = performance.now() - start;
        return elapsed >= 0 && elapsed < budgetMs
          ? Effect.succeed(value)
          : Effect.fail(unavailable("timeout"));
      }),
    );
  });
export const isLookupTimeout = (error: unknown) =>
  error instanceof PipelineError &&
  error.stage === "lookup" &&
  error.reason === "timeout";
export const retryLookupTimeout = <Value, Failure, Requires>(
  read: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.retry(read, {
    times: 1,
    schedule: Schedule.jittered(Schedule.spaced(200)),
    while: isLookupTimeout,
  });
