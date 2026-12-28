import { Record, Schema } from "effect";

import { SEVERITIES } from "../errors/severity.ts";
import { isUuid } from "../lib/ids.ts";
import { Json } from "./json-schema.ts";

export const ISSUE_ORDERS = [
  "last_seen",
  "first_seen",
  "occurrences",
  "users",
  "sessions",
  "severity",
] as const;

export const UNSUPPORTED_ISSUES_FILTERS = [
  "assignee",
  "filterGroup",
  "personId",
  "release",
  "user",
  "volumeResolution",
] as const;

export const UNSUPPORTED_ISSUE_OPTIONS = [
  "includeBreakdown",
  "includeSparkline",
  "volumeResolution",
] as const;

const EARLIER_PERIOD =
  "For an earlier period, such as the week before last, send both dates: date_from 2026-12-07T00:00:00Z and date_to 2026-12-14T00:00:00Z.";

const rangeEnding = (dateTo: string) =>
  Schema.Struct({
    date_from: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Start of the date range as an ISO timestamp or relative date such as -7d. Defaults to -7d, which is 7 days before now whatever date_to is.",
      }),
    ),
    date_to: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description: `End of the date range as an ISO timestamp or relative date. Defaults to now when omitted. ${dateTo} ${EARLIER_PERIOD}`,
      }),
    ),
  });

const DateRange = rangeEnding(
  "A relative date counts ahead from now: -7d is 7 days from now. A plain day means its 00:00 UTC, so the same day as start and end doesn't cover that day. For one whole day, such as yesterday, send the next day as the end, with the project's UTC offset: date_from 2026-12-14 and date_to 2026-12-15T00:00:00-05:00 in New York.",
);

export const EventsDateRange = rangeEnding(
  "A relative date counts back from now: -7d is 7 days ago. A plain day means its 00:00 in the project's timezone, so the same day as start and end finds nothing. For one whole day, such as yesterday, send the next day as the end: date_from 2026-12-14 and date_to 2026-12-15.",
);

const dateRange = (description: string) =>
  Schema.optionalKey(DateRange.annotate({ description }));

const FilterTestAccounts = Schema.optionalKey(
  Schema.Boolean.annotate({
    description:
      "OpenHawk can't leave test accounts out of error tracking yet. When the project has test account filters, send false to count their events too. Defaults to true, which is refused then.",
  }),
);

const text = (maximum: number, description: string) =>
  Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(maximum)).annotate({ description }),
  );

const oneOrMore = (description: string) =>
  Schema.optionalKey(
    Schema.Union([Schema.String, Schema.NonEmptyArray(Schema.String)]).annotate(
      { description },
    ),
  );

export const OrderDirection = Schema.optionalKey(
  Schema.Literals(["ASC", "DESC"]).annotate({
    description: "Sort direction. Defaults to DESC.",
    default: "DESC",
  }),
);

export const Offset = Schema.optionalKey(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: "Number of results to skip for pagination. Defaults to 0.",
    default: 0,
  }),
);

export const IssuesFields = {
  dateRange: dateRange(
    "Date range for occurrences. Defaults to the last 7 days.",
  ),
  status: Schema.optionalKey(
    Schema.Literals([
      "archived",
      "active",
      "resolved",
      "pending_release",
      "suppressed",
      "all",
    ]).annotate({
      description:
        "Filter by issue status. Defaults to active. OpenHawk never sets archived or pending_release.",
      default: "active",
    }),
  ),
  orderBy: Schema.optionalKey(
    Schema.Literals(ISSUE_ORDERS).annotate({
      description: "Field to sort issues by. Defaults to occurrences.",
      default: "occurrences",
    }),
  ),
  orderDirection: OrderDirection,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description: "Maximum number of issues to return. Defaults to 10.",
      default: 10,
    }),
  ),
  offset: Offset,
  firstSeenAfter: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Only issues first seen after this ISO timestamp or relative date, such as -24h or -7d.",
    }),
  ),
  fingerprint: oneOrMore("Exact exception fingerprint filter."),
  library: oneOrMore("Exact $lib filter, for example posthog-js."),
  searchQuery: text(
    500,
    "Free-text search across exception types, values, stack frame sources and functions, and the event's email. Also finds issues by the name and description shown, or by ID.",
  ),
  filePath: text(1000, "Stack-frame source text search."),
  url: text(1000, "Substring match on $current_url."),
  filterTestAccounts: FilterTestAccounts,
};

export const IssueFields = {
  issueId: Schema.String.annotate({
    description: "Error tracking issue ID.",
    format: "uuid",
  }).check(
    Schema.makeFilter((id: string) =>
      isUuid(id) ? undefined : "Must be a valid UUID.",
    ),
  ),
  dateRange: dateRange(
    "Date range for issue impact and latest-event metadata. Defaults to the last 7 days.",
  ),
  filterTestAccounts: FilterTestAccounts,
};

const isUnset = (value: unknown) =>
  value === null ||
  value === false ||
  value === 0 ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

const refusing = <Names extends string>(names: readonly Names[]) =>
  Record.fromIterableWith(names, (name) => [
    name,
    Schema.optionalKey(
      Json.check(
        Schema.makeFilter(
          (value) =>
            isUnset(value) ||
            `OpenHawk doesn't support ${name} yet. Leave it out.`,
        ),
      ),
    ),
  ]);

export const IssuesQuery = Schema.Struct({
  ...IssuesFields,
  ...refusing(UNSUPPORTED_ISSUES_FILTERS),
}).annotate({ identifier: "ErrorTrackingIssuesListQueryRequest" });

export const IssueQuery = Schema.Struct({
  ...IssueFields,
  ...refusing(UNSUPPORTED_ISSUE_OPTIONS),
}).annotate({ identifier: "ErrorTrackingIssueQueryRequest" });

const Uuid = Schema.String.annotate({ format: "uuid" });
const NullableText = Schema.NullOr(Schema.String);
const Severity = Schema.NullOr(Schema.Literals(SEVERITIES));
const Moment = Schema.String.annotate({ format: "date-time" });

const Counts = {
  occurrences: Schema.Int,
  users: Schema.Int,
  sessions: Schema.Int,
};

export const IssuesResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Uuid,
      name: NullableText,
      description: NullableText.annotate({
        description: "Cut to a short preview. The issue query returns it all.",
      }),
      status: Schema.String,
      severity: Severity,
      first_seen: Moment,
      last_seen: Moment,
      library: NullableText,
      source: NullableText,
      assignee: Schema.Null.annotate({
        description: "Always null: OpenHawk doesn't assign issues.",
      }),
      aggregations: Schema.Struct(Counts),
    }).annotate({ identifier: "ErrorTrackingIssueListItem" }),
  ),
  hasMore: Schema.Boolean,
  limit: Schema.Int,
  offset: Schema.Int,
  nextOffset: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "ErrorTrackingIssuesListResponse" });

export const IssueDetail = Schema.Struct({
  id: Uuid,
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  status: Schema.String,
  severity: Schema.optionalKey(Schema.Literals(SEVERITIES)),
  first_seen: Moment,
  last_seen: Moment.annotate({
    description:
      "When the issue last occurred in dateRange, or ever when it didn't occur in dateRange.",
  }),
  library: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  function: Schema.optionalKey(Schema.String),
  top_in_app_frame: Schema.optionalKey(Schema.Record(Schema.String, Json)),
  impact: Schema.Struct({
    occurrences: Schema.optionalKey(Counts.occurrences),
    users: Schema.optionalKey(Counts.users),
    sessions: Schema.optionalKey(Counts.sessions),
  }).annotate({
    description: "Empty when the issue didn't occur in dateRange.",
  }),
  external_issues: Schema.Array(Json),
  summary_status: Schema.Literal("not_generated").annotate({
    description: "OpenHawk writes no AI summaries.",
  }),
}).annotate({ identifier: "ErrorTrackingIssueDetail" });
