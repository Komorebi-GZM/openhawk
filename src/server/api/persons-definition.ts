import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";

import { DELETION_STATUSES } from "../../event-erasure/event-erasure.ts";
import {
  AUTHENTICATED_ERRORS,
  Conflict,
  CountedPage,
  Query,
  Person,
  PersonBulkDeleteRequest,
  PersonDeletion,
  PersonDeletionStatus,
  PersonPage,
  apiError,
} from "./api-schemas.ts";
import { AccessScope, Unlisted } from "./envelope.ts";
import { postHogOperation } from "./posthog-operation.ts";

const Project = { project_id: Schema.String };

export const PersonEndpoints = [
  HttpApiEndpoint.get("listPersons", "/:project_id/persons", {
    params: Project,
    query: {
      limit: Query,
      offset: Query,
      distinct_id: Query,
      email: Query,
      search: Query,
      properties: Query,
      include_matched_fields: Query,
      client_query_id: Query,
      format: Query,
    },
    success: PersonPage,
    error: [...AUTHENTICATED_ERRORS, apiError(429), apiError(504)],
  }).annotateMerge(
    postHogOperation({
      id: "persons_list",
      tags: ["persons"],
      scope: "person:read",
      queryTypes: {
        limit: { type: "integer", maximum: 1000 },
        properties: { type: "array", items: { type: "object" } },
        include_matched_fields: { type: "boolean" },
        format: { type: "string", enum: ["json"] },
      },
    }),
  ),
  HttpApiEndpoint.post(
    "bulkDeletePersons",
    "/:project_id/persons/bulk_delete",
    {
      params: Project,
      payload: PersonBulkDeleteRequest,
      success: PersonDeletion.pipe(HttpApiSchema.status(202)),
      error: [...AUTHENTICATED_ERRORS, Conflict],
    },
  ).annotateMerge(
    postHogOperation({
      id: "persons_bulk_delete_create",
      tags: ["persons"],
      scope: "person:write",
    }),
  ),
  HttpApiEndpoint.get(
    "personDeletionStatus",
    "/:project_id/persons/deletion_status",
    {
      params: Project,
      query: {
        limit: Query,
        offset: Query,
        person_uuid: Query,
        status: Query,
      },
      success: CountedPage(PersonDeletionStatus),
      error: AUTHENTICATED_ERRORS,
    },
  ).annotateMerge(
    postHogOperation({
      id: "persons_deletion_status_list",
      tags: ["persons"],
      scope: "person:read",
      queryTypes: {
        person_uuid: { type: "string", format: "uuid" },
        status: { type: "string", enum: DELETION_STATUSES },
      },
    }),
  ),
  HttpApiEndpoint.get("getPerson", "/:project_id/persons/:id", {
    params: { ...Project, id: Schema.String },
    success: Person,
    error: AUTHENTICATED_ERRORS,
  }).annotateMerge(
    postHogOperation({
      id: "persons_retrieve",
      tags: ["persons"],
      scope: "person:read",
    }),
  ),
  HttpApiEndpoint.delete("deletePerson", "/:project_id/persons/:id", {
    params: { ...Project, id: Schema.String },
    query: {
      delete_events: Query,
      delete_recordings: Query,
      keep_person: Query,
    },
    success: HttpApiSchema.Accepted,
    error: [...AUTHENTICATED_ERRORS, Conflict],
  })
    .annotateMerge(Unlisted)
    .annotate(AccessScope, "person"),
] as const;
