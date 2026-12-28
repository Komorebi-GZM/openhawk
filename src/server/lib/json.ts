import { Option, Schema } from "effect";

export const JsonRecord = Schema.Record(Schema.String, Schema.Unknown);

export const isJsonRecord = Schema.is(JsonRecord);

const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecord);

export const asJsonRecord = (value: unknown): Record<string, unknown> =>
  Option.getOrElse(decodeJsonRecord(value), () => ({}));
