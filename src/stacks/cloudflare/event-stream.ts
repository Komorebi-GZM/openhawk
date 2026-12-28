import { Effect } from "effect";

import type { EventStream } from "../../server/storage/event-stream.ts";
import { EventStreamUnavailable } from "../../server/storage/event-stream.ts";
import type { StreamRecord } from "../../server/storage/stream-record.ts";

interface PipelineBinding {
  readonly send: (records: StreamRecord[]) => Promise<void>;
}

const UNEXPECTED = "Unexpected stream response";
const LASTING_FAILURES = [
  "Too many subrequests",
  "Stream not found",
  "No such stream",
];
const KNOWN_FAILURES = [
  UNEXPECTED,
  "Network connection lost",
  "internal error",
  ...LASTING_FAILURES,
];

const knownFailure = (cause: unknown) => {
  const text = String(cause).toLowerCase();
  return KNOWN_FAILURES.find((known) => text.includes(known.toLowerCase()));
};

const unavailable = (cause: unknown) => {
  const logText = knownFailure(cause);
  return new EventStreamUnavailable({
    cause,
    logText,
    lasting:
      cause instanceof TypeError ||
      (logText !== undefined && LASTING_FAILURES.includes(logText)),
  });
};

export const pipelineEventStream = (
  pipeline: PipelineBinding,
): EventStream["Service"] => ({
  append: (records) =>
    Effect.tryPromise({
      try: (): Promise<unknown> => pipeline.send([...records]),
      catch: unavailable,
    }).pipe(
      Effect.filterOrFail(
        (reply) => reply === undefined,
        () => unavailable(new Error(UNEXPECTED)),
      ),
      Effect.asVoid,
    ),
});
