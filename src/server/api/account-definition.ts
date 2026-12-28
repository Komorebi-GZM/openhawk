import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import {
  CurrentUser,
  OrganizationDetail,
  OrganizationPage,
  PersonalApiKey,
  PersonalApiKeyFields,
  PersonalApiKeyPatch,
  ProjectPage,
} from "./account-schemas.ts";
import { AUTHENTICATED_ERRORS, apiError, Query } from "./api-schemas.ts";
import {
  ApiEnvelope,
  Interruptible,
  InterruptibleUnlisted,
  Unlisted,
} from "./envelope.ts";
import { postHogOperation } from "./posthog-operation.ts";
import {
  ProjectCreateFields,
  ProjectDetail,
  ProjectFields,
} from "./project-schemas.ts";
import { PersonalApiKey as KeyAuth } from "./security.ts";

const KEYS = "/api/personal_api_keys";
const Key = { id: Schema.String };

export const PersonalApiKeysGroup = HttpApiGroup.make("personalApiKeys")
  .annotateMerge(Unlisted)
  .add(
    HttpApiEndpoint.get("listPersonalApiKeys", KEYS, {
      success: Schema.Array(PersonalApiKey),
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.post("createPersonalApiKey", KEYS, {
      payload: PersonalApiKeyFields,
      success: PersonalApiKey.pipe(HttpApiSchema.status(201)),
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.get("getPersonalApiKey", `${KEYS}/:id`, {
      params: Key,
      success: PersonalApiKey,
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.patch("updatePersonalApiKey", `${KEYS}/:id`, {
      params: Key,
      payload: PersonalApiKeyPatch,
      success: PersonalApiKey,
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.put("replacePersonalApiKey", `${KEYS}/:id`, {
      params: Key,
      payload: PersonalApiKeyFields,
      success: PersonalApiKey,
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.delete("deletePersonalApiKey", `${KEYS}/:id`, {
      params: Key,
      success: HttpApiSchema.NoContent,
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.post("rollPersonalApiKey", `${KEYS}/:id/roll`, {
      params: Key,
      success: PersonalApiKey,
      error: AUTHENTICATED_ERRORS,
    }),
  )
  .middleware(KeyAuth)
  .middleware(ApiEnvelope);

const PROJECTS = "/api/projects";
const WRITE_ERRORS = [...AUTHENTICATED_ERRORS, apiError(409)];
const Project = { project_id: Schema.String };

export const ProjectAdminGroup = HttpApiGroup.make("projectAdmin")
  .annotateMerge(Unlisted)
  .add(
    HttpApiEndpoint.get("listProjects", PROJECTS, {
      query: {
        limit: Query,
        offset: Query,
        search: Query,
        tags: Query,
        tags_match: Query,
      },
      success: ProjectPage,
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.post("createProject", PROJECTS, {
      payload: ProjectFields,
      success: ProjectDetail.pipe(HttpApiSchema.status(201)),
      error: WRITE_ERRORS,
    }),
    HttpApiEndpoint.get("getProject", `${PROJECTS}/:project_id`, {
      params: Project,
      success: ProjectDetail,
      error: AUTHENTICATED_ERRORS,
    }),
    HttpApiEndpoint.patch("updateProject", `${PROJECTS}/:project_id`, {
      params: Project,
      payload: ProjectFields,
      success: ProjectDetail,
      error: WRITE_ERRORS,
    }),
    HttpApiEndpoint.put("replaceProject", `${PROJECTS}/:project_id`, {
      params: Project,
      payload: ProjectFields,
      success: ProjectDetail,
      error: WRITE_ERRORS,
    }),
    HttpApiEndpoint.delete("deleteProject", `${PROJECTS}/:project_id`, {
      params: Project,
      success: HttpApiSchema.NoContent,
      error: WRITE_ERRORS,
    }),
  )
  .middleware(KeyAuth)
  .middleware(ApiEnvelope);

const ORGANIZATIONS = "/api/organizations";
const ORGANIZATION_PROJECTS = `${ORGANIZATIONS}/:organization_id/projects`;
const ORGANIZATION_PROJECT = `${ORGANIZATION_PROJECTS}/:id`;
const Organization = { organization_id: Schema.String };
const OrganizationProject = { ...Organization, id: Schema.String };

const projectOperation = (action: string, access: "read" | "write") =>
  postHogOperation({
    id: `organizations_projects_${action}`,
    tags: ["organizations", "projects"],
    scope: `project:${access}`,
    pathTypes: { id: { type: "integer", format: "int64" } },
    queryTypes: { tags_match: { type: "string", enum: ["all", "any"] } },
  });

export const AccountGroup = HttpApiGroup.make("account")
  .add(
    HttpApiEndpoint.get("getCurrentUser", "/api/users/@me", {
      success: CurrentUser,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(InterruptibleUnlisted),
    HttpApiEndpoint.get("listOrganizations", ORGANIZATIONS, {
      query: { limit: Query, offset: Query },
      success: OrganizationPage,
      error: AUTHENTICATED_ERRORS,
    })
      .annotateMerge(
        postHogOperation({
          id: "list",
          tags: ["organizations", "organizations"],
          scope: "organization:read",
        }),
      )
      .annotate(Interruptible, true),
    HttpApiEndpoint.get("getOrganization", `${ORGANIZATIONS}/:id`, {
      params: { id: Schema.String },
      success: OrganizationDetail,
      error: AUTHENTICATED_ERRORS,
    })
      .annotateMerge(
        postHogOperation({
          id: "retrieve",
          pathFormats: { id: "uuid" },
          tags: ["organizations", "organizations"],
          scope: "organization:read",
        }),
      )
      .annotate(Interruptible, true),
    HttpApiEndpoint.get("listOrganizationProjects", ORGANIZATION_PROJECTS, {
      params: Organization,
      query: {
        limit: Query,
        offset: Query,
        search: Query,
        tags: Query,
        tags_match: Query,
      },
      success: ProjectPage,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(projectOperation("list", "read")),
    HttpApiEndpoint.post("createOrganizationProject", ORGANIZATION_PROJECTS, {
      params: Organization,
      payload: ProjectCreateFields,
      success: ProjectDetail.pipe(HttpApiSchema.status(201)),
      error: WRITE_ERRORS,
    }).annotateMerge(projectOperation("create", "write")),
    HttpApiEndpoint.get("getOrganizationProject", ORGANIZATION_PROJECT, {
      params: OrganizationProject,
      success: ProjectDetail,
      error: AUTHENTICATED_ERRORS,
    }).annotateMerge(projectOperation("retrieve", "read")),
    HttpApiEndpoint.patch("updateOrganizationProject", ORGANIZATION_PROJECT, {
      params: OrganizationProject,
      payload: ProjectFields,
      success: ProjectDetail,
      error: WRITE_ERRORS,
    }).annotateMerge(projectOperation("partial_update", "write")),
    HttpApiEndpoint.put("replaceOrganizationProject", ORGANIZATION_PROJECT, {
      params: OrganizationProject,
      payload: ProjectFields,
      success: ProjectDetail,
      error: WRITE_ERRORS,
    }).annotateMerge(projectOperation("update", "write")),
    HttpApiEndpoint.delete("deleteOrganizationProject", ORGANIZATION_PROJECT, {
      params: OrganizationProject,
      success: HttpApiSchema.NoContent,
      error: WRITE_ERRORS,
    }).annotateMerge(projectOperation("destroy", "write")),
  )
  .middleware(KeyAuth)
  .middleware(ApiEnvelope);
