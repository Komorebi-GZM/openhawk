import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { StreamRecord } from "./stream-record.ts";

export class EventStreamUnavailable extends Schema.TaggedError<EventStreamUnavailable>()(
  "EventStreamUnavailable",
  {
    cause: Schema.Defect(),
    logText: Schema.optional(Schema.String),
    lasting: Schema.optional(Schema.Boolean),
  },
) {}

export class EventStream extends Context.Service<
  EventStream,
  {
    readonly append: (
      records: readonly StreamRecord[],
    ) => Effect.Effect<void, EventStreamUnavailable>;
  }
>()("openhawk/EventStream") {}
