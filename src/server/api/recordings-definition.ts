import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";

import {
  apiError,
  AUTHENTICATED_ERRORS,
  Conflict,
  Query,
  Recording,
  RecordingPage,
  SnapshotBlocks,
  SnapshotSources,
} from "./api-schemas.ts";
import { AccessScope, Unlisted } from "./envelope.ts";
import { postHogOperation } from "./posthog-operation.ts";

const Project = { project_id: Schema.String };

export const RecordingEndpoints = [
  HttpApiEndpoint.get("listRecordings", "/:project_id/session_recordings", {
    params: Project,
    query: {
      limit: Query,
      offset: Query,
      date_from: Query,
      date_to: Query,
      person_uuid: Query,
      distinct_ids: Query,
      properties: Query,
      operand: Query,
      session_ids: Query,
      session_recording_id: Query,
      filter_session_ids_by_date: Query,
    },
    success: RecordingPage,
    error: [...AUTHENTICATED_ERRORS, apiError(429), apiError(504)],
  }).annotateMerge(
    postHogOperation({
      id: "session_recordings_list",
      tags: ["replay", "session_recordings"],
      scope: "session_recording:read",
    }),
  ),
  HttpApiEndpoint.delete(
    "deleteRecording",
    "/:project_id/session_recordings/:id",
    {
      params: { ...Project, id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: AUTHENTICATED_ERRORS,
    },
  ).annotateMerge(
    postHogOperation({
      id: "session_recordings_destroy",
      pathFormats: { id: "uuid" },
      tags: ["replay", "session_recordings"],
      scope: "session_recording:write",
    }),
  ),
  HttpApiEndpoint.get("getRecording", "/:project_id/session_recordings/:id", {
    params: { ...Project, id: Schema.String },
    success: Recording,
    error: AUTHENTICATED_ERRORS,
  }).annotateMerge(
    postHogOperation({
      id: "session_recordings_retrieve",
      pathFormats: { id: "uuid" },
      tags: ["replay", "session_recordings"],
      scope: "session_recording:read",
    }),
  ),
  HttpApiEndpoint.get(
    "getRecordingSnapshots",
    "/:project_id/session_recordings/:id/snapshots",
    {
      params: { ...Project, id: Schema.String },
      query: {
        source: Query,
        start_blob_key: Query,
        end_blob_key: Query,
        sources_version: Query,
        decompress: Query,
      },
      success: [SnapshotSources, ...SnapshotBlocks],
      error: [...AUTHENTICATED_ERRORS, Conflict],
    },
  )
    .annotateMerge(Unlisted)
    .annotate(AccessScope, "session_recording"),
] as const;
