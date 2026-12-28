import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import type { Clock } from "./clock.ts";

export type EventCountsBy = "day" | "event" | "total";

export const TOP_EVENTS = 10;
export const COUNT_TIMEOUT_MS = 5000;

export interface CountRequest {
  readonly projectId: number;
  readonly since: string;
  readonly until?: string | undefined;
  readonly event: string | undefined;
  readonly clock: Clock;
}

export const CountRow = Schema.Struct({
  key: Schema.String,
  count: Schema.Finite,
});

export type Counted =
  | {
      readonly _tag: "Counted";
      readonly rows: readonly (typeof CountRow.Type)[];
    }
  | { readonly _tag: "Erased" }
  | { readonly _tag: "ProjectUnavailable" };

export interface CountRange {
  readonly lower?: string;
  readonly upper?: string;
}

export class EventCounts extends Context.Service<
  EventCounts,
  {
    readonly since: (
      by: EventCountsBy,
      request: CountRequest,
    ) => Effect.Effect<Counted, QueryFailure>;
    readonly inRange: (
      projectId: number,
      range: CountRange,
    ) => Effect.Effect<number, QueryFailure>;
  }
>()("openhawk/EventCounts") {}
