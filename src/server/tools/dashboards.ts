import { Effect, Schema } from "effect";

import {
  changeDashboard,
  createDashboard,
  getDashboard,
  listDashboards,
} from "../api/dashboards.ts";
import {
  DashboardCreate,
  DashboardId,
  TileUpdate,
} from "../api/request-bodies.ts";
import { IncludeDashboards, orEmpty, PageInput } from "./dashboard-input.ts";
import { only, without, withoutNulls } from "./response.ts";
import type { ToolBuilder } from "./run.ts";
import { linkTo, pageUrl } from "./run.ts";

const QUERY = "tiles.*.insight.query";

const HIDDEN = [
  "user_access_level",
  "creation_mode",
  "deleted",
  "created_by.uuid",
  "created_by.distinct_id",
  "tiles.*.color",
  "tiles.*.insight.result",
  "tiles.*.insight.hasMore",
  "tiles.*.insight.columns",
  "tiles.*.insight.hogql",
  "tiles.*.insight.types",
  "tiles.*.insight.query_status",
  "tiles.*.insight.alerts",
  "tiles.*.insight.dashboards",
  "tiles.*.insight.dashboard_tiles",
  "tiles.*.insight.user_access_level",
  "tiles.*.insight.order",
  "tiles.*.insight.deleted",
  "tiles.*.insight.timezone",
  "tiles.*.insight.created_by.uuid",
  "tiles.*.insight.created_by.distinct_id",
  "tiles.*.insight.last_modified_by.uuid",
  "tiles.*.insight.last_modified_by.distinct_id",
];

const CONFIRMED = [
  "id",
  "name",
  "description",
  "pinned",
  "tags",
  "filters",
  "variables",
  "tiles.*.id",
  "tiles.*.layouts",
  "tiles.*.insight.id",
  "tiles.*.insight.short_id",
  "tiles.*.insight.name",
];

const NOT_OFFERED = [
  "breakdown_colors",
  "data_color_theme_id",
  "delete_insights",
  "grid_spacing",
  "group_display",
  "groups",
  "layout_compaction",
  "quick_filter_ids",
  "tags",
  "use_dashboard",
  "use_template",
];

const Id = DashboardId.annotate({
  description: "A unique integer value identifying this dashboard.",
});

const { name, description, pinned } = DashboardCreate.fields;

const settable = {
  name: Schema.optionalKey(Schema.NullOr(name.schema)),
  description,
  pinned,
};

export const dashboardTools = (tool: ToolBuilder) => ({
  dashboards_get_all: tool.project({
    title: "Get all dashboards",
    description:
      "List dashboards in the project, pinned ones included. Returns name, description, pinned status, tags, and creation metadata. This tool has no search or filters, so page through the list with `limit` and `offset`. Tiles and insights are not included: use `dashboard_get` to fetch a dashboard's tiles.",
    risk: "read",
    unsupported: [
      "created_by",
      "exclude_generated",
      "folder",
      "ordering",
      "pinned",
      "search",
      "tags",
    ],
    input: PageInput,
    run: (query, { id, context }) =>
      Effect.map(
        listDashboards(id, query, linkTo(context, id, "dashboards/")),
        (page) => ({
          ...page,
          results: page.results.map((dashboard) => ({
            ...dashboard,
            _posthogUrl: pageUrl(context, id, `?dashboard=${dashboard.id}`),
          })),
          _posthogUrl: pageUrl(context, id),
        }),
      ),
  }),
  dashboard_get: tool.project({
    title: "Get dashboard",
    description:
      'Get a specific dashboard by ID. Returns the dashboard with all its tiles: insight IDs, short IDs, names and descriptions, and layout information. Insight query definitions are omitted by default. Use `insight_get` with a tile\'s insight `short_id` to read one definition, or pass `expand: ["tiles.*.insight.query"]` to include all of them (only on small dashboards). Insight results are never included.',
    risk: "read",
    unsupported: ["filters_override", "variables_override"],
    input: {
      id: Id,
      expand: Schema.optionalKey(
        Schema.NonEmptyArray(Schema.Literal(QUERY)).annotate({
          description:
            "Optional list of response fields to include that the response omits by default, each a dot-path. Omit to keep the response small.",
        }),
      ),
      ...IncludeDashboards,
    },
    run: ({ id: dashboard, expand }, { id, timezone, context }) =>
      Effect.map(
        getDashboard({ projectId: id, timezone }, String(dashboard)),
        (found) => ({
          ...withoutNulls(
            without(found, expand === undefined ? [...HIDDEN, QUERY] : HIDDEN),
          ),
          _posthogUrl: pageUrl(context, id, `?dashboard=${dashboard}`),
        }),
      ),
  }),
  dashboard_create: tool.project({
    title: "Create dashboard",
    description:
      "Create a new, empty dashboard. Provide a name and optional description and pinned status. Everyone who opens the dashboard sees the description, so write one or two short sentences for them, or skip it when the name already says it. To add tiles, pass the returned `id` in `dashboards` to `insight_create` or `insight_update`.",
    risk: "write",
    unsupported: NOT_OFFERED,
    input: { ...settable, ...IncludeDashboards },
    run: (
      { include_dashboards: _asked, ...body },
      { id, timezone, caller, context },
    ) =>
      Effect.map(
        createDashboard({ projectId: id, timezone }, orEmpty(body), caller),
        (created) => ({
          ...withoutNulls(without(created, HIDDEN)),
          _posthogUrl: pageUrl(context, id, `?dashboard=${created.id}`),
        }),
      ),
  }),
  dashboard_update: tool.project({
    title: "Update dashboard",
    description:
      "Resize or reposition a dashboard's tiles, or update its name, description and pinned status. Call `dashboard_get` first for the tile IDs, then pass `tiles` with each tile's `id` and a `layouts` object. The desktop grid (`layouts.sm`) is 12 columns wide. Send a complete box (x, y, w and h), not just the value you want to change. Boxes are stored as sent and overlaps are not resolved, so plan the whole grid and send every tile you move in one request. To remove a tile, call `insight_update` with `dashboards` leaving this dashboard out. The response confirms the write with the dashboard settings and, per tile, its id, layouts and insight.",
    risk: "write",
    idempotent: true,
    unsupported: [...NOT_OFFERED, "filters"],
    input: {
      id: Id,
      ...settable,
      tiles: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: TileUpdate.fields.id,
            layouts: TileUpdate.fields.layouts,
          }),
        ).annotate({
          description:
            "Dashboard tiles to update, each identified by its tile ID.",
        }),
      ),
      ...IncludeDashboards,
    },
    run: (
      { id: dashboard, include_dashboards: _asked, ...body },
      { id, timezone, context },
    ) =>
      Effect.map(
        changeDashboard(
          { projectId: id, timezone },
          String(dashboard),
          orEmpty(body),
        ),
        (changed) => ({
          ...withoutNulls(only(changed, CONFIRMED)),
          _posthogUrl: pageUrl(context, id, `?dashboard=${dashboard}`),
        }),
      ),
  }),
  dashboard_delete: tool.project({
    title: "Delete dashboard",
    description:
      "Delete a dashboard by ID. The dashboard will be soft-deleted and no longer appear in lists. Its insights are kept.",
    risk: "write",
    destructive: true,
    input: { id: Id },
    run: ({ id: dashboard }, { id, timezone }) =>
      changeDashboard({ projectId: id, timezone }, String(dashboard), {
        deleted: true,
      }),
  }),
});
