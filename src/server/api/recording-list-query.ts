import { Effect, Option, Record, Schema } from "effect";

import { queryDecoder, refusing, saying, textWhere } from "./decoding.ts";
import type { PageQuery } from "./pagination.ts";
import { PageFields, pageQuery, searchOf, textParams } from "./pagination.ts";
import { PersonPropertyFilter, RANGE_FITS } from "./person-filter-schema.ts";
import { VISITED_PAGE } from "./person-filters.ts";
import { EventFilter, EventFilters, OPERANDS } from "./recording-events.ts";
import {
  LISTABLE_ORDERS,
  ORDER_DIRECTIONS,
  orderParam,
} from "./recording-order.ts";

export const DEFAULT_DATE_FROM = "-3d";

const RELATIVE_HINT =
  "An ISO 8601 date or timestamp (a date alone covers the whole day), or a time relative to now such as -24h, -7d, -2w, -1m, -1y or -1mStart. As in PostHog, text that is neither counts as now.";

const RecordingPropertyFilter = Schema.Union([
  Schema.Struct({
    ...PersonPropertyFilter.fields,
    type: Schema.Literal("person"),
  })
    .check(RANGE_FITS)
    .annotate({ identifier: "RecordingPersonFilter" }),
  Schema.Struct({
    ...PersonPropertyFilter.fields,
    key: Schema.Literal(VISITED_PAGE).annotate({
      description: "The address of a page visited during the recording.",
    }),
    type: Schema.Literal("recording"),
  })
    .check(RANGE_FITS)
    .annotate({ identifier: "VisitedPageFilter" }),
]);

export const ListRecordingsQuery = Schema.Struct({
  date_from: Schema.optionalKey(
    Schema.String.annotate({
      description: `Only recordings that started at or after this time. ${RELATIVE_HINT} Defaults to ${DEFAULT_DATE_FROM}.`,
    }),
  ),
  date_to: Schema.optionalKey(
    Schema.String.annotate({
      description: `Only recordings that started at or before this time. ${RELATIVE_HINT}`,
    }),
  ),
  person_uuid: Schema.optionalKey(
    Schema.String.annotate({ description: "Only recordings of this person." }),
  ),
  distinct_ids: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "Only recordings of the persons with these distinct IDs.",
    }),
  ),
  session_ids: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "Only these recordings, whatever their date.",
    }),
  ),
  session_recording_id: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Put this recording first, with matches_filters false if the other parameters leave it out.",
    }),
  ),
  filter_session_ids_by_date: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Apply date_from and date_to to session_ids too.",
    }),
  ),
  order: Schema.optionalKey(
    Schema.Literals(LISTABLE_ORDERS).annotate({
      description: "What to order recordings by. Defaults to start_time.",
    }),
  ),
  order_direction: Schema.optionalKey(
    Schema.Literals(ORDER_DIRECTIONS).annotate({
      description: "ASC or DESC. Defaults to DESC.",
    }),
  ),
  events: Schema.optionalKey(
    Schema.Array(EventFilter).annotate({
      description:
        "Only recordings whose session has these events, by name. A null name matches any event.",
    }),
  ),
  operand: Schema.optionalKey(
    Schema.Literals(OPERANDS).annotate({
      description:
        "AND: a recording needs every one of properties and events. OR: any one of them. Every other parameter always applies. Defaults to AND.",
    }),
  ),
  after: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The next_cursor of the previous page, to load the page after it. Ignored when offset is given.",
    }),
  ),
  properties: Schema.optionalKey(
    Schema.Array(RecordingPropertyFilter).annotate({
      description:
        "Only recordings that match these filters, all of them or any one by operand: on the person's properties, or on the pages visited. The person key distinct_id is any distinct ID of the person.",
    }),
  ),
  filter_test_accounts: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Leave out recordings of persons that the project's test account filters match.",
    }),
  ),
  ...PageFields,
});
type Query = typeof ListRecordingsQuery.Type;
export type ListRecordingsQuery = PageQuery & {
  readonly [Name in Exclude<keyof Query, keyof PageQuery>]?:
    | Query[Name]
    | undefined;
};

const StringList = Schema.optionalKey(
  Schema.fromJsonString(Schema.Array(Schema.String)).pipe(
    saying("Input should be a valid list."),
  ),
);

const JSON_SCALAR = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false)$/u;

const dateProblem = (value: string) =>
  !JSON_SCALAR.test(value.trim()) || "Input should be a valid string.";

const TRUE_TEXT = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_TEXT = new Set(["0", "off", "f", "false", "n", "no"]);

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown),
);

const pydanticBool = (raw: string): boolean | null | undefined => {
  const value = Option.getOrElse(decodeJson(raw), () => raw);
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (value === 0 || value === 1) {
    return value === 1;
  }
  const text = typeof value === "string" ? value.toLowerCase() : "";
  return TRUE_TEXT.has(text) || (FALSE_TEXT.has(text) ? false : undefined);
};

const decodeList = queryDecoder(
  Schema.Struct({
    order_direction: Schema.optionalKey(
      Schema.Literals(ORDER_DIRECTIONS).annotate({
        message: "Input should be 'ASC' or 'DESC'.",
      }),
    ),
    ...refusing(
      ["actions", "comment_text", "console_log_filters", "having_predicates"],
      ["[]"],
      (name) => `OpenHawk can't filter recordings by ${name} yet.`,
    ),
    date_from: textWhere(dateProblem),
    date_to: textWhere(dateProblem),
    distinct_ids: StringList,
    session_ids: StringList,
    events: Schema.optionalKey(EventFilters),
    properties: Schema.optionalKey(
      Schema.fromJsonString(Schema.Array(RecordingPropertyFilter)).pipe(
        saying(
          "OpenHawk can filter recordings only by person properties and by visited_page: a list of {type: person, key, value, operator} or {type: recording, key: visited_page, value, operator}.",
        ),
      ),
    ),
    operand: Schema.optionalKey(
      Schema.Literals(OPERANDS).annotate({
        message: "Input should be 'AND' or 'OR'.",
      }),
    ),
    filter_test_accounts: textWhere(
      (raw) =>
        pydanticBool(raw) !== undefined ||
        "Input should be a valid boolean, unable to interpret input.",
    ),
  }),
);

const KEPT_NULLS = new Set([
  "order_direction",
  "operand",
  "filter_test_accounts",
]);

export const listQuery = (url: URL) =>
  Effect.gen(function* parseListQuery() {
    const sent = searchOf(url);
    const order = yield* orderParam(sent["order"] ?? null);
    const query = yield* decodeList(
      Record.filter(
        sent,
        (value, name) => value?.trim() !== "null" || KEPT_NULLS.has(name),
      ),
    );
    return {
      ...pageQuery(sent),
      ...textParams(sent, ["person_uuid", "session_recording_id", "after"]),
      ...query,
      order,
      ...(sent["date_from"]?.trim() === "null" ? { date_from: "-7d" } : {}),
      events: query.events?.map(({ id = null }) => ({
        type: "events" as const,
        id,
      })),
      filter_session_ids_by_date: sent["filter_session_ids_by_date"] === "1",
      filter_test_accounts:
        pydanticBool(query.filter_test_accounts ?? "null") === true,
    };
  });
