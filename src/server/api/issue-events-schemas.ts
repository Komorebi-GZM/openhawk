import { Schema } from "effect";

import { DateTimeText, JsonObject, Uuid } from "./api-schemas.ts";

const IssueEvent = Schema.Struct({
  uuid: Uuid,
  event: Schema.String,
  properties: JsonObject,
  timestamp: DateTimeText,
  team_id: Schema.Int,
  distinct_id: Schema.String,
  elements_chain: Schema.String,
  created_at: DateTimeText,
  person_mode: Schema.String,
});

export const NO_PERSON = "00000000-0000-0000-0000-000000000000";

const EventPerson = Schema.Struct({
  distinct_id: Schema.String,
  uuid: Schema.optionalKey(Uuid),
  created_at: Schema.optionalKey(DateTimeText),
  properties: Schema.optionalKey(JsonObject),
});

const PersonDisplayName = Schema.Struct({
  display_name: Schema.String,
  id: Uuid,
  distinct_id: Schema.String,
});

export const NamedIssueEvents = Schema.Array(
  Schema.Tuple([IssueEvent, PersonDisplayName]),
);

export const IssueEventsResult = Schema.Struct({
  columns: Schema.Array(Schema.String),
  types: Schema.Array(Schema.String),
  results: Schema.Union([
    NamedIssueEvents,
    Schema.Array(
      Schema.Array(
        Schema.Union([
          IssueEvent,
          PersonDisplayName,
          EventPerson,
          Schema.String,
        ]),
      ),
    ),
  ]),
  hasMore: Schema.Boolean,
  nextCursor: Schema.NullOr(Schema.String),
});
