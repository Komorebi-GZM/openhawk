import { Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";

import {
  AccountGroup,
  PersonalApiKeysGroup,
  ProjectAdminGroup,
} from "./account-definition.ts";
import { LAKE_READ_ERRORS } from "./api-error-schemas.ts";
import {
  AUTHENTICATED_ERRORS,
  CountedPage,
  EventPage,
  EventsResult,
  FoundGroup,
  Group,
  GroupType,
  Page,
  Query,
  Release,
  SqlResult,
  SymbolSetsCheck,
  SymbolSetsFinish,
  SymbolSetsStart,
  TrendsResult,
  apiError,
} from "./api-schemas.ts";
import { DashboardsGroup } from "./dashboards-definition.ts";
import {
  AccessScope,
  ApiEnvelope,
  FurtherScope,
  InterruptibleUnlisted,
  Unlisted,
  JsonBody,
  ProjectAccess,
} from "./envelope.ts";
import { includesPerson } from "./events-params.ts";
import { IssueEventsResult } from "./issue-events-schemas.ts";
import { IssueEndpoints } from "./issues-definition.ts";
import { PersonEndpoints } from "./persons-definition.ts";
import { postHogOperation } from "./posthog-operation.ts";
import { RecordingEndpoints } from "./recordings-definition.ts";
import {
  CreateReleaseRequest as ReleaseCreate,
  QueryBody,
} from "./request-bodies.ts";
import { SchemaGroup } from "./schema-definition.ts";
import { PersonalApiKey } from "./security.ts";
import { SymbolUploadEndpoint } from "./symbol-upload-definition.ts";

const personScope = (url: URL) =>
  includesPerson(url) ? "person:read" : undefined;

const Project = { project_id: Schema.String };

const ProjectsGroup = HttpApiGroup.make("projects")
  .add(
    HttpApiEndpoint.post("query", "/:project_id/query", {
      params: Project,
      payload: QueryBody,
      success: Schema.Union([
        EventsResult,
        SqlResult,
        TrendsResult,
        IssueEventsResult,
      ]),
      error: [
        ...AUTHENTICATED_ERRORS,
        apiError(422),
        apiError(429),
        apiError(504),
      ],
    })
      .middleware(JsonBody)
      .annotateMerge(InterruptibleUnlisted)
      .annotate(AccessScope, "query:read")
      .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    ...PersonEndpoints,
    HttpApiEndpoint.get("listGroupTypes", "/:project_id/groups_types", {
      params: Project,
      success: Schema.Array(GroupType),
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(
      postHogOperation({
        id: "groups_types_list",
        tags: ["groups_types"],
        scope: "group:read",
      }),
    ),
    HttpApiEndpoint.get("listGroups", "/:project_id/groups", {
      params: Project,
      query: {
        group_type_index: Query,
        search: Query,
        group_key: Query,
        cursor: Query,
      },
      success: Page(Group),
      error: [...AUTHENTICATED_ERRORS, apiError(504)],
    }).annotateMerge(
      postHogOperation({
        id: "groups_list",
        tags: ["groups"],
        scope: "group:read",
        requiredQuery: ["group_type_index"],
      }),
    ),
    HttpApiEndpoint.get("findGroup", "/:project_id/groups/find", {
      params: Project,
      query: {
        group_type_index: Query,
        group_key: Query,
        skip_create_notebook: Query,
      },
      success: FoundGroup,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(
      postHogOperation({
        id: "groups_find_retrieve",
        tags: ["groups"],
        scope: "group:read",
        requiredQuery: ["group_type_index", "group_key"],
        queryTypes: { skip_create_notebook: { type: "boolean" } },
      }),
    ),
    HttpApiEndpoint.get("listEvents", "/:project_id/events", {
      params: Project,
      query: {
        after: Query,
        before: Query,
        distinct_id: Query,
        event: Query,
        format: Query,
        include_person: Query,
        limit: Query,
        offset: Query,
        person_id: Query,
      },
      success: EventPage,
      error: LAKE_READ_ERRORS,
    })
      .annotateMerge(
        postHogOperation({
          id: "events_list",
          tags: ["events"],
          scope: "query:read",
          queryTypes: {
            after: { type: "string", format: "date-time" },
            before: { type: "string", format: "date-time" },
            format: { type: "string", enum: ["json"] },
            include_person: { type: "boolean" },
            person_id: { type: "integer" },
          },
        }),
      )
      .annotate(FurtherScope, personScope),
    ...IssueEndpoints,
    HttpApiEndpoint.get(
      "listReleases",
      "/:project_id/error_tracking/releases",
      {
        params: Project,
        query: {
          limit: Query,
          offset: Query,
          version: Query,
          project: Query,
        },
        success: CountedPage(Release),
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_releases_list",
        tags: ["error_tracking"],
        scope: "error_tracking:read",
      }),
    ),
    HttpApiEndpoint.post(
      "createRelease",
      "/:project_id/error_tracking/releases",
      {
        params: Project,
        payload: ReleaseCreate,
        success: Release.pipe(HttpApiSchema.status(201)),
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_releases_create",
        tags: ["error_tracking"],
        scope: "error_tracking:write",
      }),
    ),
    HttpApiEndpoint.get(
      "getRelease",
      "/:project_id/error_tracking/releases/:id",
      {
        params: { ...Project, id: Schema.String },
        success: Release,
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_releases_retrieve",
        tags: ["error_tracking"],
        scope: "error_tracking:read",
      }),
    ),
    HttpApiEndpoint.get(
      "getReleaseByHash",
      "/:project_id/error_tracking/releases/hash/:hash_id",
      {
        params: { ...Project, hash_id: Schema.String },
        success: Release,
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_releases_hash_retrieve",
        tags: ["error_tracking"],
        scope: "error_tracking:read",
      }),
    ),
    HttpApiEndpoint.post(
      "checkSymbolSets",
      "/:project_id/error_tracking/symbol_sets/bulk_check_upload",
      {
        params: Project,
        payload: SymbolSetsCheck,
        success: Schema.Struct({
          chunk_ids_to_upload: Schema.Array(Schema.String),
        }),
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_symbol_sets_bulk_check_upload_create",
        tags: ["error_tracking"],
        scope: "error_tracking:write",
      }),
    ),
    HttpApiEndpoint.post(
      "startSymbolSets",
      "/:project_id/error_tracking/symbol_sets/bulk_start_upload",
      {
        params: Project,
        payload: SymbolSetsStart,
        success: Schema.Struct({
          id_map: Schema.Record(
            Schema.String,
            Schema.Struct({
              presigned_url: Schema.Struct({
                url: Schema.String,
                fields: Schema.Record(Schema.String, Schema.String),
              }),
              presigned_put_url: Schema.String,
              symbol_set_id: Schema.String,
            }),
          ),
        }).pipe(HttpApiSchema.status(201)),
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_symbol_sets_bulk_start_upload_create",
        tags: ["error_tracking"],
        scope: "error_tracking:write",
      }),
    ),
    HttpApiEndpoint.post(
      "finishSymbolSets",
      "/:project_id/error_tracking/symbol_sets/bulk_finish_upload",
      {
        params: Project,
        payload: SymbolSetsFinish,
        success: Schema.Struct({ success: Schema.Boolean }),
        error: AUTHENTICATED_ERRORS,
      },
    ).annotateMerge(
      postHogOperation({
        id: "error_tracking_symbol_sets_bulk_finish_upload_create",
        tags: ["error_tracking"],
        scope: "error_tracking:write",
      }),
    ),
    ...RecordingEndpoints,
    HttpApiEndpoint.get("getProcessing", "/:project_id/processing", {
      params: Project,
      success: Schema.Struct({ late: Schema.Boolean }),
      error: AUTHENTICATED_ERRORS,
    })
      .annotateMerge(Unlisted)
      .annotate(AccessScope, "project:read"),
  )
  .middleware(ProjectAccess)
  .middleware(PersonalApiKey)
  .add(SymbolUploadEndpoint)
  .middleware(ApiEnvelope)
  .prefix("/api/projects");

export const OpenHawkApi = HttpApi.make("openhawk")
  .add(
    ProjectsGroup,
    DashboardsGroup,
    PersonalApiKeysGroup,
    ProjectAdminGroup,
    AccountGroup,
    SchemaGroup,
  )
  .annotateMerge(OpenApi.annotations({ title: "OpenHawk", version: "1" }));
