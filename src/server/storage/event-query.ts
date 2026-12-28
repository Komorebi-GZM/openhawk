import type { Effect } from "effect";
import { Context, Data } from "effect";

import type { Engine } from "../hawkql/printer.ts";

export interface QueryRows {
  readonly columns: readonly string[];
  readonly types: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

export class QueryRefused extends Data.TaggedError("QueryRefused")<{
  readonly message: string;
  readonly tooMuchData?: boolean;
}> {}

export class QueryResultTooLarge extends Data.TaggedError(
  "QueryResultTooLarge",
)<{ readonly limit: number }> {}

export class QueryUnprocessable extends Data.TaggedError("QueryUnprocessable")<{
  readonly cause: unknown;
}> {}

export class QueryUnavailable extends Data.TaggedError("QueryUnavailable")<{
  readonly cause: unknown;
}> {}

export type QueryFailure =
  | QueryRefused
  | QueryResultTooLarge
  | QueryUnprocessable
  | QueryUnavailable;

export const ReadDeadline = Context.Reference<number>(
  "openhawk/storage/ReadDeadline",
  { defaultValue: () => Number.POSITIVE_INFINITY },
);

export const DEFAULT_RESULT_BYTES = 16 * 1024 * 1024;

export class EventQuery extends Context.Service<
  EventQuery,
  {
    readonly engine: Engine;
    readonly run: (
      sql: string,
      maxBytes?: number,
    ) => Effect.Effect<QueryRows, QueryFailure>;
  }
>()("openhawk/EventQuery") {}
