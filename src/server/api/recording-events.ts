import { Schema } from "effect";

import { storedTextProblem } from "../hawkql/literal.ts";
import { saying } from "./decoding.ts";

export const EventFilter = Schema.Struct({
  type: Schema.Literal("events"),
  id: Schema.NullOr(Schema.String).annotate({
    description: "The event name, or null for any event.",
  }),
});
export type EventFilter = typeof EventFilter.Type;

export const OPERANDS = ["AND", "OR"] as const;

export const unencodableEvent = (
  events: readonly Partial<EventFilter>[],
): string | undefined =>
  events
    .map(({ id }) =>
      typeof id === "string" ? storedTextProblem(id) : undefined,
    )
    .find((found) => found !== undefined);

export const EventFilters = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      ...EventFilter.fields,
      id: Schema.optionalKey(EventFilter.fields.id),
      properties: Schema.optionalKey(
        Schema.NullOr(Schema.Array(Schema.Unknown)),
      ),
    }),
  ),
).pipe(
  saying(
    "OpenHawk can filter recordings only by event name: a list of {type: events, id}.",
  ),
  Schema.check(
    Schema.makeFilter((events) =>
      events.some((each) => (each.properties ?? []).length > 0)
        ? "OpenHawk can't filter recordings by event properties yet."
        : unencodableEvent(events),
    ),
  ),
);
