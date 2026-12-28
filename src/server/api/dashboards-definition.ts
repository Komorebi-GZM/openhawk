import { Record, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { AUTHENTICATED_ERRORS, Query } from "./api-schemas.ts";
import { ApiEnvelope, JsonBody, ProjectAccess } from "./envelope.ts";
import { INSIGHT_FILTERS } from "./insight-filter-names.ts";
import { Json } from "./json-schema.ts";
import { postHogOperation } from "./posthog-operation.ts";
import {
  DashboardCreate,
  DashboardUpdate,
  InsightCreate,
  InsightUpdate,
} from "./request-bodies.ts";
import { PersonalApiKey } from "./security.ts";

const Project = { project_id: Schema.String };
const ById = { ...Project, id: Schema.String };
const PageQuery = { limit: Query, offset: Query };

const UserBasic = Schema.NullOr(
  Schema.Struct({
    id: Schema.Null,
    uuid: Schema.NullOr(Schema.String),
    distinct_id: Schema.NullOr(Schema.String),
    first_name: Schema.String,
    last_name: Schema.String,
    email: Schema.NullOr(Schema.String),
  }),
);

const MatchType = Schema.NullOr(Schema.Literals(["exact", "similar"]));

const Insight = Schema.Struct({
  id: Schema.Finite,
  short_id: Schema.String,
  name: Schema.NullOr(Schema.String),
  derived_name: Schema.Null,
  description: Schema.NullOr(Schema.String),
  query: Json,
  order: Schema.optionalKey(Schema.Null),
  deleted: Schema.Boolean,
  dashboards: Schema.Array(Schema.Finite),
  dashboard_tiles: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      dashboard_id: Schema.Finite,
      deleted: Schema.Boolean,
    }),
  ),
  result: Schema.Null,
  last_refresh: Schema.optionalKey(Schema.Null),
  is_cached: Schema.optionalKey(Schema.Boolean),
  columns: Schema.optionalKey(Schema.Null),
  hasMore: Schema.optionalKey(Schema.Null),
  hogql: Schema.optionalKey(Schema.Null),
  query_status: Schema.optionalKey(Schema.Null),
  types: Schema.optionalKey(Schema.Null),
  created_at: Schema.String,
  created_by: UserBasic,
  last_modified_at: Schema.String,
  last_modified_by: UserBasic,
  updated_at: Schema.optionalKey(Schema.String),
  favorited: Schema.optionalKey(Schema.Boolean),
  saved: Schema.Boolean,
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  user_access_level: Schema.optionalKey(Schema.String),
  timezone: Schema.optionalKey(Schema.String),
  action_names: Schema.optionalKey(Schema.Null),
  alerts: Schema.optionalKey(Schema.Array(Json)),
  cache_target_age: Schema.optionalKey(Schema.Null),
  filter_override_context: Schema.optionalKey(Schema.Null),
  is_sample: Schema.optionalKey(Schema.Boolean),
  last_viewed_at: Schema.optionalKey(Schema.Null),
  next_allowed_client_refresh: Schema.optionalKey(Schema.Null),
  query_scan: Schema.optionalKey(Schema.Null),
  resolved_compare_date_range: Schema.optionalKey(Schema.Null),
  resolved_date_range: Schema.optionalKey(Schema.Null),
  search_match_type: Schema.optionalKey(MatchType),
  warnings: Schema.optionalKey(Schema.Null),
});

const DashboardBasic = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  description: Schema.String,
  pinned: Schema.Boolean,
  created_at: Schema.String,
  created_by: UserBasic,
  last_accessed_at: Schema.optionalKey(Schema.Null),
  last_viewed_at: Schema.optionalKey(Schema.Null),
  last_refresh: Schema.optionalKey(Schema.Null),
  file_system_id: Schema.optionalKey(Schema.Null),
  file_system_path: Schema.optionalKey(Schema.Null),
  folder: Schema.optionalKey(Schema.Null),
  team_id: Schema.optionalKey(Schema.Finite),
  is_shared: Schema.optionalKey(Schema.Boolean),
  deleted: Schema.Boolean,
  creation_mode: Schema.String,
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  user_access_level: Schema.optionalKey(Schema.String),
});

const ListedDashboard = Schema.Struct({
  ...DashboardBasic.fields,
  search_match_type: Schema.optionalKey(MatchType),
});

const JsonObject = Schema.Record(Schema.String, Json);

export const Dashboard = Schema.Struct({
  ...DashboardBasic.fields,
  filters: JsonObject,
  variables: Schema.optionalKey(JsonObject),
  persisted_filters: Schema.optionalKey(Schema.NullOr(JsonObject)),
  persisted_variables: Schema.optionalKey(Schema.Null),
  customization: Schema.optionalKey(JsonObject),
  skipped_insights: Schema.optionalKey(Schema.Array(Json)),
  tiles: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      insight: Insight,
      text: Schema.optionalKey(Schema.Null),
      layouts: Json,
      color: Schema.NullOr(Schema.String),
      order: Schema.Finite,
      last_refresh: Schema.optionalKey(Schema.Null),
      is_cached: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

const Paged = <Item extends Schema.Top>(item: Item) =>
  Schema.Struct({
    count: Schema.Finite,
    next: Schema.NullOr(Schema.String),
    previous: Schema.NullOr(Schema.String),
    results: Schema.Array(item),
  });

export const DashboardList = Paged(ListedDashboard);

const operation = (id: string, object: string, access: "read" | "write") =>
  postHogOperation({
    id,
    tags: [object === "dashboard" ? "dashboards" : "insights"],
    scope: `${object}:${access}`,
  });

export const DashboardsGroup = HttpApiGroup.make("dashboards")
  .add(
    HttpApiEndpoint.get("listDashboards", "/:project_id/dashboards", {
      params: Project,
      query: {
        ...PageQuery,
        created_by: Query,
        creation_mode: Query,
        exclude_generated: Query,
        pinned: Query,
        search: Query,
        tags: Query,
      },
      success: DashboardList,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(operation("dashboards_list", "dashboard", "read")),
    HttpApiEndpoint.post("createDashboard", "/:project_id/dashboards", {
      params: Project,
      payload: DashboardCreate,
      success: Dashboard.pipe(HttpApiSchema.status(201)),
      error: AUTHENTICATED_ERRORS,
    })
      .middleware(JsonBody)
      .annotateMerge(operation("dashboards_create", "dashboard", "write")),
    HttpApiEndpoint.get("getDashboard", "/:project_id/dashboards/:id", {
      params: ById,
      success: Dashboard,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(operation("dashboards_retrieve", "dashboard", "read")),
    HttpApiEndpoint.patch("updateDashboard", "/:project_id/dashboards/:id", {
      params: ById,
      payload: DashboardUpdate,
      success: Dashboard,
      error: AUTHENTICATED_ERRORS,
    })
      .middleware(JsonBody)
      .annotateMerge(
        operation("dashboards_partial_update", "dashboard", "write"),
      ),
    HttpApiEndpoint.put("replaceDashboard", "/:project_id/dashboards/:id", {
      params: ById,
      payload: DashboardUpdate,
      success: Dashboard,
      error: AUTHENTICATED_ERRORS,
    })
      .middleware(JsonBody)
      .annotateMerge(operation("dashboards_update", "dashboard", "write")),
    HttpApiEndpoint.get("listInsights", "/:project_id/insights", {
      params: Project,
      query: {
        ...PageQuery,
        ...Record.fromIterableWith(INSIGHT_FILTERS, (name) => [name, Query]),
      },
      success: Paged(Insight),
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(operation("insights_list", "insight", "read")),
    HttpApiEndpoint.post("createInsight", "/:project_id/insights", {
      params: Project,
      payload: InsightCreate,
      success: Insight.pipe(HttpApiSchema.status(201)),
      error: AUTHENTICATED_ERRORS,
    })
      .middleware(JsonBody)
      .annotateMerge(operation("insights_create", "insight", "write")),
    HttpApiEndpoint.get("getInsight", "/:project_id/insights/:id", {
      params: ById,
      success: Insight,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(operation("insights_retrieve", "insight", "read")),
    HttpApiEndpoint.patch("updateInsight", "/:project_id/insights/:id", {
      params: ById,
      payload: InsightUpdate,
      success: Insight,
      error: AUTHENTICATED_ERRORS,
    })
      .middleware(JsonBody)
      .annotateMerge(operation("insights_partial_update", "insight", "write")),
    HttpApiEndpoint.put("replaceInsight", "/:project_id/insights/:id", {
      params: ById,
      payload: InsightUpdate,
      success: Insight,
      error: AUTHENTICATED_ERRORS,
    })
      .middleware(JsonBody)
      .annotateMerge(operation("insights_update", "insight", "write")),
  )
  .middleware(ProjectAccess)
  .middleware(PersonalApiKey)
  .middleware(ApiEnvelope)
  .prefix("/api/projects");
