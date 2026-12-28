import { Schema } from "effect";

export const CURSOR_ID = 1;

export const StoredPosition = Schema.Struct({
  table: Schema.String,
  parent: Schema.NullOr(Schema.String),
  child: Schema.NullOr(Schema.String),
  offset: Schema.Finite,
});
