import { Effect, Schema } from "effect";

import { ApiError } from "../api/errors.ts";
import { PageFields } from "../api/pagination.ts";
import { ListRecordingsQuery } from "../api/recording-list-query.ts";
import { listRecordings } from "../api/recording-list.ts";
import { orderParam, RECORDING_ORDERS } from "../api/recording-order.ts";
import {
  deleteRecording,
  getRecording,
  RecordingId,
} from "../api/recordings.ts";
import { without } from "./response.ts";
import type { ToolBuilder } from "./run.ts";
import { pageUrl } from "./run.ts";

const recordingNotFound = (id: string) => ({
  found: false,
  id,
  reason: "recording_not_found",
  message:
    "No session recording is available for this ID in the active project.",
});

const {
  after,
  filter_test_accounts,
  order_direction,
  person_uuid,
  properties,
  session_ids,
} = ListRecordingsQuery.fields;

const date = (description: string) =>
  Schema.optionalKey(Schema.NullOr(Schema.String).annotate({ description }));

export const replayTools = (tool: ToolBuilder) => ({
  query_session_recordings_list: tool.project({
    title: "List session recordings",
    description: `List session recordings in the project. Returns recording metadata including duration, activity counts, console errors, start URL, and interaction metrics. Use this tool to find, filter, and explore session recordings, also called session replays.

Be minimalist. Only include filters and settings essential to answer the user's question. Filter by date, person, session IDs or \`properties\`. To find people by email or name, filter on that person property with \`icontains\`. To find a page address, use type \`recording\` and key \`visited_page\`.

Sort by \`start_time\` (default), \`duration\`, \`activity_score\`, \`console_error_count\`, \`click_count\`, \`keypress_count\`, \`mouse_activity_count\`, \`active_seconds\` or \`inactive_seconds\`. Default direction is \`DESC\`.

Returns 50 recordings by default. To get the next page, send the same query again with \`after\` set to \`next_cursor\`. When \`has_next\` is \`false\`, the response is the last page and \`next_cursor\` is \`null\`.`,
    risk: "read",
    input: {
      kind: Schema.optionalKey(
        Schema.Literal("RecordingsQuery").annotate({
          default: "RecordingsQuery",
        }),
      ),
      date_from: date(
        "Start of the date range: relative (-7d, -24h) or absolute (2025-01-15). Defaults to -3d.",
      ),
      date_to: date(
        "End of the date range, relative or absolute. Defaults to now.",
      ),
      person_uuid,
      session_ids,
      properties: properties.annotate({
        description:
          "Only recordings that match every one of these filters: on the person's properties, or on the pages visited. The person key distinct_id is any distinct ID of the person.",
      }),
      filter_test_accounts,
      order: Schema.optionalKey(
        Schema.Literals(RECORDING_ORDERS).annotate({
          description: "Field to sort recordings by. Defaults to start_time.",
        }),
      ),
      order_direction,
      limit: PageFields.limit,
      after,
    },
    run: (query, { id, timezone, context }) =>
      Effect.gen(function* listQueriedRecordings() {
        const { kind: _kind, date_from, date_to, order, ...rest } = query;
        const page = yield* listRecordings(
          { projectId: id, timezone, lane: "api" },
          {
            ...rest,
            ...(date_from === undefined || date_from === null
              ? {}
              : { date_from }),
            ...(date_to === undefined || date_to === null ? {} : { date_to }),
            order: yield* orderParam(order ?? null),
          },
        );
        return {
          query: { kind: "RecordingsQuery", ...query },
          results: page.results,
          has_next: page.has_next,
          next_cursor: page.next_cursor ?? null,
          _posthogUrl: pageUrl(context, id, "/recordings"),
        };
      }),
  }),
  session_recording_get: tool.project({
    title: "Get session recording",
    description:
      "Get a specific session recording by ID. Returns full recording metadata including duration, interaction counts, console log counts, and a compact person summary (id, name, distinct IDs). The person's full property bag is not included; use `persons_retrieve` when you need a person's properties. Any `$session_id` value from an event can be passed as the `id` parameter to this tool. Note: a `$session_id` on an event does not guarantee a recording exists. When no recording is available, the tool returns `found: false` with reason `recording_not_found`; this is a normal lookup result, not a tool failure.",
    risk: "read",
    input: { id: RecordingId },
    run: (args, { id, context }) =>
      getRecording(id, args.id).pipe(
        Effect.map((recording) => ({
          ...without(recording, ["person.properties"]),
          _posthogUrl: pageUrl(
            context,
            id,
            `/recordings/${encodeURIComponent(args.id)}`,
          ),
        })),
        Effect.catchIf(
          (error) => error instanceof ApiError && error.status === 404,
          () => Effect.succeed(recordingNotFound(args.id)),
        ),
      ),
  }),
  session_recording_delete: tool.project({
    title: "Delete session recording",
    description:
      "Delete a session recording by ID. This permanently removes the recording data. Use for privacy or compliance workflows. Deleting a recording that is already gone, or never existed, succeeds too.",
    risk: "write",
    destructive: true,
    idempotent: true,
    input: { id: RecordingId },
    run: (args, { id }) => Effect.as(deleteRecording(id, args.id), {}),
  }),
});
