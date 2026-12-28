import { Effect, Option, Semaphore } from "effect";

import { PipelineError } from "../ingest/event-sink.ts";
import { warnDropped } from "./dropped-events.ts";
import type { ReplayStore } from "./replay-store.ts";
import type { BoundedStream } from "./send-bound.ts";
import { boundedSend } from "./send-bound.ts";
import type { SessionChunk } from "./snapshots.ts";
import type { StreamRecord } from "./stream-record.ts";
import { streamAfterReplay } from "./stream-replay.ts";

export const MAX_WAITING_BYTES = 32 * 1024 * 1024;
export const REQUEST_BYTES = 32 * 1024;

const waiting = Semaphore.makeUnsafe(MAX_WAITING_BYTES);

const total = (sizes: Iterable<number>) => {
  let bytes = REQUEST_BYTES;
  for (const size of sizes) {
    bytes += size;
  }
  return bytes;
};

const whileRoom =
  (sizes: Iterable<number>) =>
  <Success, Failure, Requirements>(
    work: Effect.Effect<Success, Failure, Requirements>,
  ) =>
    work.pipe(
      waiting.withPermitsIfAvailable(total(sizes)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new PipelineError({ status: 503, stage: "send", reason: "full" }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

interface PreparedCapture {
  readonly batches: readonly StreamRecord[][];
  readonly recordings: SessionChunk[];
  readonly dropped: readonly string[];
  readonly oversized: readonly string[];
}

const sendAll = Effect.fnUntraced(function* sent(
  batches: PreparedCapture["batches"],
  stream: BoundedStream,
) {
  for (const batch of batches) {
    yield* boundedSend(stream, batch);
  }
});

export const deliverPrepared = Effect.fnUntraced(function* delivered(
  { batches, recordings, dropped, oversized }: PreparedCapture,
  stream: BoundedStream,
  store: ReplayStore["Service"],
) {
  const sizes = recordings.map(({ size }) => size);
  const sending =
    sizes.length > 0
      ? yield* streamAfterReplay(stream, store, recordings.splice(0)).pipe(
          whileRoom(sizes),
        )
      : stream;
  yield* sendAll(batches, sending).pipe(
    whileRoom(batches.flat().map(({ properties }) => properties.length)),
  );
  yield* warnDropped([
    ...dropped,
    ...oversized.map(() => "event_too_large" as const),
  ]);
  if (oversized.length > 0) {
    return yield* new PipelineError({ status: 413, oversized });
  }
  return yield* Effect.void;
});
