import { Context, Data, Effect } from "effect";
import type { SchemaError } from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";

import type { EventStreamUnavailable } from "../storage/event-stream.ts";
import type { ReplayStoreError } from "../storage/replay-store.ts";
import type { IngestEvent } from "./envelope.ts";

type CaptureStage = "lookup" | "send";

export class PipelineError extends Data.TaggedError("PipelineError")<{
  readonly status: 400 | 413 | 503;
  readonly stage?: CaptureStage;
  readonly reason?: "timeout" | "error" | "full";
  readonly cause?: EventStreamUnavailable;
  readonly oversized?: readonly string[];
}> {
  public readonly logText?: string;

  public constructor(args: {
    readonly status: 400 | 413 | 503;
    readonly stage?: CaptureStage;
    readonly reason?: "timeout" | "error" | "full";
    readonly cause?: EventStreamUnavailable;
    readonly oversized?: readonly string[];
  }) {
    super(args);
    if (args.stage !== undefined) {
      this.logText = `${args.stage}:${args.reason ?? "error"}`;
      this.message = this.logText;
    }
  }
}

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly cause:
    | PipelineError
    | SqlError
    | SchemaError
    | ReplayStoreError
    | StorageNotConfigured;
}> {}

export interface WriteOptions {
  readonly replay?: boolean;
}

export class EventSink extends Context.Service<
  EventSink,
  {
    readonly write: (
      events: readonly IngestEvent[],
      options?: WriteOptions,
    ) => Effect.Effect<void, StorageError>;
  }
>()("openhawk/EventSink") {}

class StorageNotConfigured extends Data.TaggedError("StorageNotConfigured")<{
  readonly binding: string;
}> {}

export const unavailableEventSink = EventSink.of({
  write: () =>
    Effect.fail(
      new StorageError({
        cause: new StorageNotConfigured({ binding: "HYPERDRIVE" }),
      }),
    ),
});
