import { DateTime, Option, Schema } from "effect";

import { postHogIsoAt } from "../lib/time.ts";

export const Timestamp = Schema.Union([
  Schema.DateTimeUtcFromDate,
  Schema.DateTimeUtcFromString,
]);

export const iso = (timestamp: DateTime.Utc): string =>
  postHogIsoAt(DateTime.toEpochMillis(timestamp));

const decodeProperties = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

export const storedProperties = (
  stored: unknown,
): Readonly<Record<string, unknown>> =>
  Option.getOrElse(decodeProperties(stored), () => ({}));
