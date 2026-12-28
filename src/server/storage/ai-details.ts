import { Cause, Effect } from "effect";

import { aiEventProcessor, enrichAiEvent } from "../ai/enrich.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { recordWithSentAt } from "./event-record.ts";
import { isAiEvent } from "./person-ops.ts";
import { storedProperties } from "./stored-properties.ts";
import { MAX_STREAM_ROW_BYTES, streamRowBytes } from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

export const withAiDetails = (
  rows: readonly StreamRecord[],
  events: readonly IngestEvent[],
  load?: Parameters<typeof aiEventProcessor>[0],
) =>
  Effect.gen(function* () {
    if (!rows.some(({ event }) => isAiEvent(event))) {
      return rows;
    }
    const processEvent = yield* aiEventProcessor(load);
    return yield* Effect.forEach(rows, (row) => {
      const source = events[row.request_index];
      if (source === undefined || !isAiEvent(row.event)) {
        return Effect.succeed(row);
      }
      return Effect.gen(function* () {
        const { name, properties } = yield* enrichAiEvent(
          processEvent,
          row.event,
          source.properties,
        );
        const detailed = yield* Effect.fromResult(
          recordWithSentAt(
            { ...row, event: name },
            storedProperties(name, properties),
            source,
          ),
        );
        return streamRowBytes(detailed) > MAX_STREAM_ROW_BYTES ? row : detailed;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("AI event stored as it was sent", {
              error: Cause.pretty(cause),
            }),
            row,
          ),
        ),
      );
    });
  });
