import { Clock, Effect, Fiber, Ref, Schedule } from "effect";

import { safeFailure } from "../http/server-errors.ts";
import { PipelineError } from "../ingest/event-sink.ts";
import type { EventStream, EventStreamUnavailable } from "./event-stream.ts";
import type { StreamRecord } from "./stream-record.ts";

type Append = EventStream["Service"]["append"];

export interface BoundedStream {
  readonly append: Append;
  readonly bound?: SendBound;
}

const SEND_TIMEOUT_MS = 8000;

export const LOOKUP_DEADLINE_MS = 9500;

export const CAPTURE_DEADLINE_MS = 20_000;

const SEND_PAUSES = Schedule.min([
  Schedule.exponential("250 millis"),
  Schedule.spaced("2 seconds"),
]).pipe(Schedule.jittered);

export interface SendBound {
  readonly timeoutMs?: number;
  readonly deadline?: number;
  readonly keepAlive?: (work: Promise<unknown>) => void;
}

const logLate = (
  sending: Fiber.Fiber<void, EventStreamUnavailable>,
  started: bigint,
  rows: number,
) => {
  const log = (message: string, stage: string, why = {}) =>
    Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
      Effect.logWarning(message, {
        stage,
        ms: Math.round(Number(now - started) / 1e6),
        rows,
        ...why,
      }),
    );
  return Effect.matchEffect(Fiber.join(sending), {
    onSuccess: () => log("capture send landed after its timeout", "send:late"),
    onFailure: (error) =>
      log(
        "capture send failed after its timeout",
        "send:late-error",
        safeFailure(error),
      ),
  });
};

export const withTimeToSend = (stream: BoundedStream) =>
  Effect.map(Clock.currentTimeMillis, (now): BoundedStream => ({
    append: stream.append,
    bound: {
      ...stream.bound,
      deadline: Math.max(
        stream.bound?.deadline ?? Infinity,
        now + SEND_TIMEOUT_MS,
      ),
    },
  }));

const sendOnce = (stream: BoundedStream, batch: StreamRecord[]) =>
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos;
    const sending = yield* Effect.forkDetach(stream.append(batch), {
      startImmediately: true,
    });
    return yield* Fiber.join(sending).pipe(
      Effect.mapError(
        (cause) =>
          new PipelineError({
            status: 503,
            stage: "send",
            reason: "error",
            cause,
          }),
      ),
      Effect.onInterrupt(() =>
        Effect.map(Effect.context(), (context) => {
          const late = Effect.runPromiseWith(context)(
            logLate(sending, started, batch.length),
          );
          stream.bound?.keepAlive?.(late);
        }),
      ),
    );
  });

export const boundedSend = (stream: BoundedStream, batch: StreamRecord[]) =>
  Effect.gen(function* () {
    const { timeoutMs = CAPTURE_DEADLINE_MS, deadline = Infinity } =
      stream.bound ?? {};
    const left = Math.min(
      timeoutMs,
      deadline - (yield* Clock.currentTimeMillis),
    );
    const timedOut = new PipelineError({
      status: 503,
      stage: "send",
      reason: "timeout",
    });
    const last = yield* Ref.make(timedOut);
    const failWithLast = Effect.flatMap(Ref.get(last), Effect.fail);
    if (left <= 0) {
      return yield* failWithLast;
    }
    return yield* Ref.set(last, timedOut).pipe(
      Effect.andThen(sendOnce(stream, batch)),
      Effect.tapError((error) => Ref.set(last, error)),
      Effect.retry({
        schedule: SEND_PAUSES,
        while: ({ cause }) => cause?.lasting !== true,
      }),
      Effect.timeoutOrElse({ duration: left, orElse: () => failWithLast }),
    );
  });
