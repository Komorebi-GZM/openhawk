import { Clock, Effect } from "effect";
import type { Atom } from "effect/reactivity";

import type { EventRange } from "@/client/lib/event-range";
import { rangeStart } from "@/client/lib/event-range";
import type { PageOf, Paging } from "@/client/lib/search-params";
import type {
  EventsResult,
  Recording as ListedRecording,
} from "@/server/api/api-schemas";

import type { QueryAtom } from "./atoms.ts";
import { api, queryFamily } from "./atoms.ts";
import { nameOf } from "./persons.ts";
import { runQuery } from "./query.ts";
import type { Api } from "./request.ts";

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export const isUuid = (value: string): boolean => UUID.test(value);

const EARLIEST_RECORDING = "1900-01-01T00:00:00Z";
const LATEST = "9999-12-31T23:59:59Z";
const SHOWN = [
  "uuid",
  "event",
  "distinct_id",
  "timestamp",
  "properties.$current_url",
  "properties.$event_type",
  "JSONExtractString(properties, '$el_text')",
  "properties.$elements_chain",
  "properties.$exception_types",
  "properties.$exception_values",
  "properties.$session_id",
] as const;

export interface RecentEvent {
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly url: string | null;
  readonly action: string | null;
  readonly text: string | null;
  readonly element: string;
  readonly error_types: string | null;
  readonly error_values: string | null;
  readonly session_id: string | null;
}

export interface Recording {
  readonly session_id: string;
  readonly distinct_id: string;
  readonly person: string;
  readonly start_time: string;
  readonly end_time: string;
  readonly start_url: string | null;
  readonly console_errors: number;
}

const recentEvent = (
  cells: (typeof EventsResult.Type)["results"][number],
): RecentEvent => {
  const [
    uuid,
    event,
    distinctId,
    timestamp,
    url,
    action,
    text,
    element,
    errorTypes,
    errorValues,
    session,
  ] = cells.map((cell) => (typeof cell === "string" ? cell : null));
  return {
    uuid: uuid ?? "",
    event: event ?? "",
    distinct_id: distinctId ?? "",
    timestamp: timestamp ?? "",
    url: url ?? null,
    action: action ?? null,
    text: text === "" ? null : (text ?? null),
    element: element ?? "",
    error_types: errorTypes ?? null,
    error_values: errorValues ?? null,
    session_id: session ?? null,
  };
};

const recording = (listed: typeof ListedRecording.Type): Recording => ({
  session_id: listed.id,
  distinct_id: listed.distinct_id ?? "",
  person: nameOf(listed.person) ?? listed.distinct_id ?? "",
  start_time: listed.start_time ?? "",
  end_time: listed.end_time ?? listed.start_time ?? "",
  start_url: listed.start_url,
  console_errors: listed.console_error_count ?? 0,
});

interface OfPerson {
  readonly projectId: number;
  readonly personId: string;
  readonly paging: Paging;
}

interface PersonEvents extends OfPerson {
  readonly range: EventRange;
}

interface EventsPage extends PageOf<RecentEvent> {
  readonly after: string;
}

const eventsFrom = (
  { projectId, personId, paging }: OfPerson,
  after: string,
  before: string,
  shown: readonly RecentEvent[] = [],
): Effect.Effect<EventsPage, unknown, Api> =>
  Effect.flatMap(
    runQuery(
      projectId,
      {
        kind: "EventsQuery",
        select: SHOWN,
        personId,
        after,
        before,
        limit: paging.size - shown.length,
      },
      (answer): answer is typeof EventsResult.Type => "hogql" in answer,
    ),
    ({ results, nextCursor }) => {
      const rows = [...shown, ...results.map((row) => recentEvent(row))];
      return nextCursor !== null && rows.length < paging.size
        ? eventsFrom({ projectId, personId, paging }, after, nextCursor, rows)
        : Effect.succeed({ rows, next: nextCursor, after });
    },
  );

export const personEventsAtom: (input: PersonEvents) => QueryAtom<EventsPage> =
  queryFamily(
    ({ range, ...request }: PersonEvents) =>
      (get: Atom.AtomContext) => {
        const { page, size, offset } = request.paging;
        if (page <= 1) {
          return Effect.flatMap(Clock.currentTimeMillis, (now) =>
            eventsFrom(request, rangeStart(range, now), LATEST),
          );
        }
        return Effect.flatMap(
          get.result(
            personEventsAtom({
              ...request,
              range,
              paging: { page: page - 1, size, offset: offset - size },
            }),
          ),
          ({ after, next }) =>
            next === null
              ? Effect.succeed({ rows: [], next, after })
              : eventsFrom(request, after, next),
        );
      },
  );

interface RecordingsQuery {
  readonly person_uuid?: string;
  readonly properties?: string;
  readonly operand?: "OR";
}

const recordings = (
  projectId: number,
  query: RecordingsQuery,
  paging: Paging,
) =>
  api((client) =>
    client.projects.listRecordings({
      params: { project_id: String(projectId) },
      query: {
        ...query,
        date_from: EARLIEST_RECORDING,
        date_to: LATEST,
        limit: String(paging.size),
        offset: String(paging.offset),
      },
    }),
  ).pipe(
    Effect.map((page): PageOf<Recording> => ({
      rows: page.results.map((listed) => recording(listed)),
      next: page.has_next ? String(paging.offset + paging.size) : null,
    })),
  );

export const personRecordingsAtom = queryFamily(
  ({ projectId, personId, paging }: OfPerson) =>
    recordings(projectId, { person_uuid: personId }, paging),
);

const containing = (type: string, key: string, text: string) => ({
  type,
  key,
  operator: "icontains",
  value: text.replaceAll(/[%\\_]/gu, String.raw`\$&`),
});

export const recordingsMatchingAtom = queryFamily(
  ({
    projectId,
    text,
    paging,
  }: {
    readonly projectId: number;
    readonly text: string;
    readonly paging: Paging;
  }) =>
    recordings(
      projectId,
      text === ""
        ? {}
        : {
            properties: JSON.stringify([
              containing("person", "email", text),
              containing("person", "name", text),
              containing("person", "distinct_id", text),
              containing("recording", "visited_page", text),
            ]),
            operand: "OR",
          },
      paging,
    ),
);
