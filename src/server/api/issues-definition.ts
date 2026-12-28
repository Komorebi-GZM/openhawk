import { Schema } from "effect";
import { HttpApiEndpoint } from "effect/http-api";

import { LAKE_READ_ERRORS } from "./api-error-schemas.ts";
import {
  AUTHENTICATED_ERRORS,
  Issue,
  IssueExists,
  IssueMoved,
  IssuePage,
  Query,
} from "./api-schemas.ts";
import { Interruptible, JsonBody } from "./envelope.ts";
import { UpdateBody as IssueUpdate } from "./issue-fields.ts";
import {
  IssueDetail,
  IssueQuery,
  IssuesQuery,
  IssuesResult,
} from "./issue-query-schemas.ts";
import { postHogOperation } from "./posthog-operation.ts";

const Project = { project_id: Schema.String };

export const IssueEndpoints = [
  HttpApiEndpoint.get("listIssues", "/:project_id/error_tracking/issues", {
    params: Project,
    query: { limit: Query, offset: Query },
    success: IssuePage,
    error: LAKE_READ_ERRORS,
  }).annotateMerge(
    postHogOperation({
      id: "error_tracking_issues_list",
      tags: ["error_tracking"],
      scope: "error_tracking:read",
    }),
  ),
  HttpApiEndpoint.post(
    "queryIssues",
    "/:project_id/error_tracking/query/issues",
    {
      params: Project,
      payload: IssuesQuery,
      success: IssuesResult,
      error: LAKE_READ_ERRORS,
    },
  )
    .middleware(JsonBody)
    .annotateMerge(
      postHogOperation({
        id: "error_tracking_query_issues_list_create",
        tags: ["error_tracking"],
        scope: "error_tracking:read",
      }),
    )
    .annotate(Interruptible, true),
  HttpApiEndpoint.post(
    "queryIssue",
    "/:project_id/error_tracking/query/issue",
    {
      params: Project,
      payload: IssueQuery,
      success: IssueDetail,
      error: LAKE_READ_ERRORS,
    },
  )
    .middleware(JsonBody)
    .annotateMerge(
      postHogOperation({
        id: "error_tracking_query_issue_create",
        tags: ["error_tracking"],
        scope: "error_tracking:read",
      }),
    )
    .annotate(Interruptible, true),
  HttpApiEndpoint.get(
    "issueExists",
    "/:project_id/error_tracking/issues/exists",
    {
      params: Project,
      success: IssueExists,
      error: AUTHENTICATED_ERRORS,
    },
  ).annotateMerge(
    postHogOperation({
      id: "error_tracking_issues_exists_retrieve",
      tags: ["error_tracking"],
      scope: "error_tracking:read",
    }),
  ),

  HttpApiEndpoint.get("getIssue", "/:project_id/error_tracking/issues/:id", {
    params: { ...Project, id: Schema.String },
    query: { fingerprint: Query },
    success: [Issue, IssueMoved],
    error: LAKE_READ_ERRORS,
  }).annotateMerge(
    postHogOperation({
      id: "error_tracking_issues_retrieve",
      tags: ["error_tracking"],
      scope: "error_tracking:read",
    }),
  ),
  HttpApiEndpoint.patch(
    "updateIssue",
    "/:project_id/error_tracking/issues/:id",
    {
      params: { ...Project, id: Schema.String },
      payload: IssueUpdate,
      success: Issue,
      error: LAKE_READ_ERRORS,
    },
  ).annotateMerge(
    postHogOperation({
      id: "error_tracking_issues_partial_update",
      tags: ["error_tracking"],
      scope: "error_tracking:write",
    }),
  ),
  HttpApiEndpoint.put(
    "replaceIssue",
    "/:project_id/error_tracking/issues/:id",
    {
      params: { ...Project, id: Schema.String },
      payload: IssueUpdate,
      success: Issue,
      error: LAKE_READ_ERRORS,
    },
  ).annotateMerge(
    postHogOperation({
      id: "error_tracking_issues_update",
      tags: ["error_tracking"],
      scope: "error_tracking:write",
    }),
  ),
] as const;
