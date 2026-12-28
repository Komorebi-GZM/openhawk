import { Effect, Schema } from "effect";

import {
  changeInsight,
  createInsight,
  getInsight,
  listInsights,
} from "../api/insights.ts";
import {
  DashboardIds,
  InsightCreate,
  SavedQuery,
  ShortText,
} from "../api/request-bodies.ts";
import { IncludeDashboards, orEmpty, PageInput } from "./dashboard-input.ts";
import { only, without } from "./response.ts";
import type { ToolBuilder } from "./run.ts";
import { linkTo, pageUrl } from "./run.ts";

const HIDDEN = [
  "result",
  "hasMore",
  "columns",
  "is_cached",
  "query_status",
  "hogql",
  "types",
];

const LISTED = [
  "id",
  "short_id",
  "name",
  "derived_name",
  "description",
  "tags",
  "favorited",
  "dashboards",
  "alerts",
  "created_at",
  "created_by.id",
  "created_by.first_name",
  "created_by.last_name",
  "created_by.email",
  "last_modified_at",
  "last_modified_by.id",
  "last_modified_by.first_name",
  "last_modified_by.last_name",
  "last_modified_by.email",
  "last_viewed_at",
];

const Id = Schema.Union([Schema.Int, Schema.String]).annotate({
  description:
    "Numeric primary key or 8-character `short_id` (for example `AaVQ8Ijw`) identifying the insight.",
});

const QueryInput = SavedQuery.annotate({
  description:
    "The insight's definition. Send a DataVisualizationNode to draw a SQL chart in OpenHawk.",
});

const settable = {
  name: InsightCreate.fields.name,
  description: Schema.optionalKey(
    Schema.NullOr(ShortText).annotate({
      description:
        "Optional, about 15 words. Omit if the name is enough. Max 400 characters.",
    }),
  ),
  dashboards: Schema.optionalKey(
    DashboardIds.annotate({
      description:
        "Dashboard IDs this insight should belong to. This is a full replacement: always include all existing dashboard IDs when adding a new one.",
    }),
  ),
};

const NOT_OFFERED = ["favorited", "tags"];

export const insightTools = (tool: ToolBuilder) => ({
  insights_list: tool.project({
    title: "Get all insights",
    description:
      "List saved insights in the project. Returns metadata only (name, description, dashboards, ownership), not the query or its results. Filter with `short_id`, or with `dashboards` for the insights on every listed dashboard. This tool can't search insights or filter them by other fields.",
    risk: "read",
    unsupported: [
      "created_by",
      "created_date_from",
      "created_date_to",
      "date_from",
      "date_to",
      "display",
      "exclude_bi",
      "favorited",
      "insight",
      "last_viewed_date_from",
      "last_viewed_date_to",
      "order",
      "search",
      "tags",
      "user",
    ],
    unsupportedEvenFalse: ["favorited", "user"],
    input: {
      short_id: Schema.optionalKey(
        Schema.String.annotate({
          description: "Only the insight with this `short_id`.",
        }),
      ),
      dashboards: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "JSON-encoded array of dashboard IDs. Returns insights attached to every listed dashboard (AND).",
        }),
      ),
      saved: Schema.optionalKey(
        Schema.Literal(true).annotate({
          description: "Only saved insights. Every OpenHawk insight is saved.",
        }),
      ),
      ...PageInput,
      ...IncludeDashboards,
    },
    run: (
      { saved: _saved, include_dashboards: _asked, ...query },
      { id, timezone, context },
    ) =>
      Effect.map(
        listInsights(
          { projectId: id, timezone },
          query,
          linkTo(context, id, "insights/", {
            short_id: query.short_id,
            dashboards: query.dashboards,
          }),
        ),
        (page) => ({
          ...page,
          results: page.results.map((insight) => ({
            ...only(insight, LISTED),
            _posthogUrl: pageUrl(context, id),
          })),
          _posthogUrl: pageUrl(context, id),
        }),
      ),
  }),
  insight_get: tool.project({
    title: "Get insight",
    description:
      "Fetch a saved insight by its numeric `id` or 8-character `short_id`. Returns the insight metadata and query definition, but not the query results. For the data behind a SQL chart, pass its `query.source.query` to `execute_sql`.",
    risk: "read",
    unsupported: ["filters_override", "variables_override"],
    input: { id: Id, ...IncludeDashboards },
    run: ({ id: insight }, { id, timezone, context }) =>
      Effect.map(
        getInsight({ projectId: id, timezone }, String(insight)),
        (found) => ({
          ...without(found, HIDDEN),
          _posthogUrl: pageUrl(context, id),
        }),
      ),
  }),
  insight_create: tool.project({
    title: "Create insight",
    description: `Create a new saved insight, a chart or graph, from a name and query definition, and add it to dashboards with \`dashboards\`. Test the SQL with \`execute_sql\` first.

Queries use PostHog's format. For a SQL chart, send a \`DataVisualizationNode\`:

\`\`\`json
{ "name": "Events per day", "query": { "kind": "DataVisualizationNode", "source": { "kind": "HawkQLQuery", "query": "SELECT toDate(timestamp) AS day, count() AS events FROM events WHERE {filters} GROUP BY day ORDER BY day", "filters": { "dateRange": { "date_from": "-30d" } } }, "display": "ActionsLineGraph", "chartSettings": { "xAxis": { "column": "day" }, "yAxis": [{ "column": "events", "settings": { "display": { "label": "Events" } } }] } } }
\`\`\`
\`HogQLQuery\` works as the source's kind too. OpenHawk draws these \`display\` types: \`BoldNumber\` (the first \`yAxis\` column of the first row), \`ActionsLineGraph\`, \`ActionsBar\`, \`ActionsStackedBar\` and \`ActionsTable\` (the default; set its columns in \`tableSettings.columns\`). Put the date range in \`source.filters\` and \`{filters}\` in the SQL, so the chart follows the dashboard's date range.

A bare SQL, trends, funnel, retention, lifecycle, stickiness or paths query is saved inside its node. Any other query is saved unchanged, and its chart says OpenHawk can't draw that type.`,
    risk: "write",
    unsupported: NOT_OFFERED,
    input: { ...settable, query: QueryInput },
    run: (body, { id, timezone, caller, context }) =>
      Effect.map(
        createInsight({ projectId: id, timezone }, orEmpty(body), caller),
        (created) => ({
          ...without(created, HIDDEN),
          _posthogUrl: pageUrl(context, id),
        }),
      ),
  }),
  insight_update: tool.project({
    title: "Update insight",
    description:
      "Update a saved insight by numeric `id` or `short_id`. Can update name, description, query, and dashboards. Returns insight metadata and the query, not its results. Query uses the same format as `insight_create`. Replacing query replaces the entire definition, so include everything you want to keep, copied from `insight_get`.",
    risk: "write",
    idempotent: true,
    unsupported: NOT_OFFERED,
    input: { id: Id, ...settable, query: Schema.optionalKey(QueryInput) },
    run: ({ id: insight, ...body }, { id, timezone, caller, context }) =>
      Effect.map(
        changeInsight(
          { projectId: id, timezone },
          String(insight),
          orEmpty(body),
          caller,
        ),
        (changed) => ({
          ...without(changed, HIDDEN),
          _posthogUrl: pageUrl(context, id),
        }),
      ),
  }),
  insight_delete: tool.project({
    title: "Delete insight",
    description:
      "Soft-delete an insight by ID. The insight will be marked as deleted and no longer appear in lists or on dashboards.",
    risk: "write",
    destructive: true,
    idempotent: true,
    input: { id: Id },
    run: ({ id: insight }, { id, timezone, caller }) =>
      changeInsight(
        { projectId: id, timezone },
        String(insight),
        { deleted: true },
        caller,
      ),
  }),
});
