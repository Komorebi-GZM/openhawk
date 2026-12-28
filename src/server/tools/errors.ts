import { Effect, Schema } from "effect";

import type { ProjectRecord } from "../../projects/projects.ts";
import { ApiError, invalidInput } from "../api/errors.ts";
import {
  DEFAULT_EVENT_CONTEXTS,
  EVENT_CONTEXTS,
} from "../api/issue-event-fields.ts";
import { UpdateBody } from "../api/issue-fields.ts";
import {
  EventsDateRange,
  IssueFields,
  IssuesFields,
  Offset,
  OrderDirection,
  UNSUPPORTED_ISSUE_OPTIONS,
  UNSUPPORTED_ISSUES_FILTERS,
} from "../api/issue-query-schemas.ts";
import {
  hasTestAccountFilters,
  issueDetail,
  sampleIssueEvents,
  searchIssues,
} from "../api/issue-search.ts";
import { updateIssue } from "../api/issues.ts";
import { boundedLakeRead } from "../api/query-slots.ts";
import { timezoneOf } from "../api/relative-dates.ts";
import {
  getRelease,
  listReleases,
  ListReleasesQuery,
} from "../api/releases.ts";
import { without } from "./response.ts";
import type { ToolBuilder, ToolFailure } from "./run.ts";
import { linkTo, pageUrl } from "./run.ts";

const HIDDEN_RELEASE_FIELDS = ["team_id", "metadata.git.remote_url"];

const withField = <Value, Requirements>(
  effect: Effect.Effect<Value, ToolFailure, Requirements>,
) =>
  Effect.catchTag(effect, "ApiError", (error) =>
    Effect.fail(
      error.attr === undefined
        ? error
        : new ApiError({
            status: error.status,
            type: error.type,
            code: error.code,
            detail: `${error.attr}: ${error.detail}`,
            attr: error.attr,
          }),
    ),
  );

const canFilterTestAccounts = (
  row: ProjectRecord,
  asked: boolean | undefined,
) =>
  asked !== false && hasTestAccountFilters(row)
    ? Effect.fail(
        invalidInput(
          "OpenHawk can't leave this project's test accounts out of error tracking yet. Send filterTestAccounts as false.",
          "filterTestAccounts",
        ),
      )
    : Effect.void;

const inTimezone = ({ id, settings }: ProjectRecord) => ({
  projectId: id,
  timezone: timezoneOf(settings["timezone"]),
});

const { version, project, offset } = ListReleasesQuery.fields;

export const errorTools = (tool: ToolBuilder) => ({
  query_error_tracking_issues_list: tool.projectRow({
    title: "Query error tracking issues list",
    description: `List and filter Error tracking issues. Returns compact issue rows with aggregate impact counts (\`occurrences\`, \`users\`, \`sessions\`).

Use this first when the user asks which errors, exceptions or crashes are happening, which errors are most common, or wants to narrow issues by status, library, fingerprint, URL or text.

Defaults: active issues, last 7 days, sorted by occurrences, 10 rows per page. Each row carries a short \`description\` preview. Use \`query_error_tracking_issue\` for the full description. This list only includes issues observed during \`dateRange\`.

Keep \`limit\` small. When \`hasMore\` is true and you need more rows, fetch the next page with \`offset\` set to \`nextOffset\`.

Use \`dateRange\` for occurrence times and \`firstSeenAfter\` for when an issue first appeared, such as new issues since a deploy. In relative dates \`m\` is months and \`M\` is minutes.

Next, use \`query_error_tracking_issue\` with \`issueId\` to inspect one issue, and \`query_error_tracking_issue_events\` for sampled exception events, stack traces, URLs and \`$session_id\` values. Pass those \`$session_id\` values to \`query_session_recordings_list\` as \`session_ids\` to see what people did before the error.`,
    risk: "read",
    unsupported: UNSUPPORTED_ISSUES_FILTERS,
    input: IssuesFields,
    run: ({ filterTestAccounts, ...query }, { row, context }) =>
      Effect.gen(function* listIssues() {
        yield* canFilterTestAccounts(row, filterTestAccounts);
        const page = yield* boundedLakeRead(
          row.id,
          "api",
          searchIssues(inTimezone(row), query),
        );
        return {
          ...page,
          results: page.results.map((issue) =>
            Object.assign(issue, {
              _posthogUrl: pageUrl(context, row.id, `/errors/${issue.id}`),
            }),
          ),
          _posthogUrl: pageUrl(context, row.id, "/errors"),
        };
      }),
  }),
  query_error_tracking_issue: tool.projectRow({
    title: "Query error tracking issue",
    description: `Get compact details for one Error tracking issue.

Use this after \`query_error_tracking_issues_list\` when you have an \`issueId\` and need issue status, severity, name/description, first/last seen timestamps, impact counts and the top in-app frame of its latest event.

- \`dateRange\`: time range for impact counts and latest-event metadata. Defaults to the last 7 days. \`impact\` is empty when the issue had no events in it. For \`top_in_app_frame\`, \`date_to\` is read as in \`query_error_tracking_issue_events\`: a relative one counts back from now.
- Empty fields are left out.
- \`summary_status\` is always \`not_generated\` and \`external_issues\` always empty: OpenHawk writes no AI summaries and links no external issues.

For stack traces, use \`query_error_tracking_issue_events\`.`,
    risk: "read",
    unsupported: UNSUPPORTED_ISSUE_OPTIONS,
    input: IssueFields,
    run: (query, { row, context }) =>
      Effect.gen(function* showIssue() {
        yield* canFilterTestAccounts(row, query.filterTestAccounts);
        const issue = yield* boundedLakeRead(
          row.id,
          "api",
          issueDetail(inTimezone(row), query.issueId, query.dateRange),
        );
        return {
          ...issue,
          _posthogUrl: pageUrl(context, row.id, `/errors/${query.issueId}`),
        };
      }),
  }),
  query_error_tracking_issue_events: tool.projectRow({
    title: "Query error tracking issue events",
    description: `Fetch sampled \`$exception\` events for one Error tracking issue.

Use this when the user asks for concrete examples, stack traces, code variables, diagnostics, or trace IDs for a specific issue.

- \`include\`: context groups to return. Defaults to compact exception, environment, navigation, and correlation context. Add \`stacktrace\`, \`code_variables\`, \`release\`, or \`diagnostics\` only when needed. \`code_variables\` implies stack frames and may contain SDK-masked sensitive values.
- \`onlyAppFrames\`: defaults to true to reduce vendor-frame noise.
- \`limit\`: defaults to 1 and maxes at 20. Keep low unless the user asks for multiple examples.

A stack trace keeps at most the 50 frames closest to the error. \`frames_omitted\` gives the number of older frames that were left out. When a stack trace is the same as one returned earlier on the page, its \`stacktrace\` is \`{"same_as_event": "<uuid>", "same_as_exception": <index>}\`. Read the frames from that event, at that index of its \`$exception_list\`.

When \`$session_id\` is present and the user asks what happened before the error, call \`query_session_recordings_list\` with \`session_ids\`.`,
    risk: "read",
    unsupported: ["filterGroup"],
    input: {
      issueId: IssueFields.issueId,
      dateRange: Schema.optionalKey(
        EventsDateRange.annotate({
          description:
            "Date range for sampled exception events. Defaults to the last 7 days.",
        }),
      ),
      include: Schema.optionalKey(
        Schema.Array(Schema.Literals(EVENT_CONTEXTS)).annotate({
          description:
            "Context groups to include. Defaults to exception, environment, navigation, and correlation.",
        }),
      ),
      onlyAppFrames: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "When true, stack traces only include in-app frames. Defaults to true.",
          default: true,
        }),
      ),
      searchQuery: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(500)).annotate({
          description:
            "Search across exception types, exception values, and current URL.",
        }),
      ),
      orderDirection: OrderDirection,
      limit: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({ minimum: 1, maximum: 20 }),
        ).annotate({
          description:
            "Maximum number of sampled exception events to return. Defaults to 1.",
          default: 1,
        }),
      ),
      offset: Offset,
      filterTestAccounts: IssueFields.filterTestAccounts,
    },
    run: ({ filterTestAccounts, issueId, ...query }, { row, context }) =>
      Effect.gen(function* listEvents() {
        yield* canFilterTestAccounts(row, filterTestAccounts);
        const page = yield* boundedLakeRead(
          row.id,
          "api",
          sampleIssueEvents(inTimezone(row), issueId, {
            limit: 1,
            offset: 0,
            orderDirection: "DESC",
            include: DEFAULT_EVENT_CONTEXTS,
            onlyAppFrames: true,
            ...query,
          }),
        );
        return {
          ...page,
          _posthogUrl: pageUrl(context, row.id, `/errors/${issueId}`),
        };
      }),
  }),
  error_tracking_issues_partial_update: tool.project({
    title: "Update error tracking issue",
    description:
      "Update an error tracking issue's status, severity, name, or description. Null clears severity, name and description.",
    risk: "write",
    idempotent: true,
    input: {
      id: Schema.String.annotate({
        description: "A UUID string identifying this error tracking issue.",
      }),
      ...UpdateBody.fields,
      text_version: Schema.optionalKey(
        Schema.Int.annotate({
          description:
            "The text_version that query_error_tracking_issue last showed. Send it with a new name or description. They are refused when events were deleted with a person since then, or since the project began if you leave it out.",
        }),
      ),
    },
    run: ({ id: issue, text_version = 0, ...body }, { id, context }) =>
      Effect.map(
        withField(updateIssue(id, "api", issue, body, text_version)),
        (updated) => ({
          ...updated,
          _posthogUrl: pageUrl(context, id, `/errors/${issue}`),
        }),
      ),
  }),
  error_tracking_releases_list: tool.project({
    title: "List error tracking releases",
    description:
      "List error tracking releases for the current project, newest first. Filter by exact release name (`project`), exact `version`, or both. Multiple releases can share the same name and version. Each release includes its stored metadata except for the Git remote URL.",
    risk: "read",
    input: {
      version,
      project,
      offset,
      limit: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({ minimum: 1, maximum: 1000 }),
        ).annotate({
          description:
            "Number of results to return per page (max 1000). Defaults to 100.",
        }),
      ),
    },
    run: (query, { id, context }) =>
      Effect.map(
        listReleases(
          id,
          query,
          linkTo(context, id, "error_tracking/releases/", {
            version: query.version,
            project: query.project,
          }),
        ),
        (page) => ({
          ...page,
          results: page.results.map((release) =>
            without(release, HIDDEN_RELEASE_FIELDS),
          ),
          _posthogUrl: pageUrl(context, id, "/errors"),
        }),
      ),
  }),
  error_tracking_releases_retrieve: tool.project({
    title: "Get error tracking release",
    description:
      "Get an error tracking release by UUID, including its stored metadata except for the Git remote URL. Use `metadata.git` to find the commit and branch a release was built from, when available.",
    risk: "read",
    input: {
      id: Schema.String.annotate({
        description: "A UUID string identifying this error tracking release.",
      }),
    },
    run: (args, { id }) =>
      Effect.map(getRelease(id, args.id), (release) =>
        without(release, HIDDEN_RELEASE_FIELDS),
      ),
  }),
});
