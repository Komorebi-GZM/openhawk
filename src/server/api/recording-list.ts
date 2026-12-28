import { Clock, Effect, Option, Predicate } from "effect";

import { Projects } from "../../projects/projects.ts";
import type { Lane } from "../../query-slots/query-slots.ts";
import { sessionIdOf } from "../../shared/session-ids.ts";
import { cleanText } from "../lib/clean-text.ts";
import { isUuid } from "../lib/ids.ts";
import { isoAt } from "../lib/time.ts";
import type { InTimezone } from "./envelope.ts";
import { invalidInput } from "./errors.ts";
import { pageOf } from "./pagination.ts";
import { personFilters, readablePattern } from "./person-filters.ts";
import { DAY_MS, recordingBody } from "./recording-body.ts";
import { unencodableEvent } from "./recording-events.ts";
import { DEFAULT_DATE_FROM } from "./recording-list-query.ts";
import type { ListRecordingsQuery } from "./recording-list-query.ts";
import { decodeCursor, encodeCursor } from "./recording-order.ts";
import type { RecordingPageRequest } from "./recording-page.ts";
import { recordingPage } from "./recording-page.ts";
import { dayEndOf, dayStartOf } from "./relative-dates.ts";

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 1000;

const isPersonOrEmpty = (filter: unknown): boolean =>
  filter === null ||
  (Predicate.isObject(filter) &&
    (Object.keys(filter).length === 0 ||
      filter["type"] === "person" ||
      filter["type"] === "empty"));

const projectTestAccountFilters = (projectId: number) =>
  Effect.gen(function* testAccountFilters() {
    const project = yield* (yield* Projects).get(projectId);
    const stored = Option.isSome(project)
      ? project.value.settings["test_account_filters"]
      : undefined;
    const filters: readonly unknown[] = Array.isArray(stored) ? stored : [];
    const refused = invalidInput(
      "OpenHawk can filter out test accounts only by person properties.",
      "filter_test_accounts",
    );
    if (!filters.every((filter) => isPersonOrEmpty(filter))) {
      return yield* refused;
    }
    return yield* personFilters(filters).pipe(Effect.mapError(() => refused));
  });

const filtersOf = (projectId: number, query: ListRecordingsQuery) =>
  Effect.gen(function* () {
    const testAccountFilters =
      query.filter_test_accounts === true
        ? yield* projectTestAccountFilters(projectId)
        : [];
    const properties = (query.properties ?? []).filter(
      ({ value }) => !(Array.isArray(value) && value.length === 0),
    );
    const owners = yield* personFilters(
      properties.filter(({ type }) => type === "person"),
    );
    const pageFilters = yield* personFilters(
      properties.flatMap(({ type, ...filter }) =>
        type === "recording" ? [filter] : [],
      ),
    );
    return query.operand === "OR" && properties.length > 0
      ? {
          personFilters: testAccountFilters,
          pageFilters: [],
          anyOf: { personFilters: owners, pageFilters },
        }
      : {
          personFilters: [...testAccountFilters, ...owners],
          pageFilters,
          anyOf: null,
        };
  });

const dayAway = (at: string, days: number) =>
  isoAt(Date.parse(at) + days * DAY_MS);

const NOTHING = { found: [], isCut: false };

const selectedRecording = (
  request: RecordingPageRequest,
  range: Pick<RecordingPageRequest, "from" | "to">,
  isAsked: boolean,
) =>
  Effect.gen(function* () {
    const { found: matching } = isAsked
      ? yield* recordingPage({ ...request, ...range })
      : NOTHING;
    if (matching.length > 0) {
      return { selected: matching, isMatch: true };
    }
    const { found } = yield* recordingPage({
      ...request,
      from: null,
      to: null,
      personUuid: null,
      distinctIds: [],
      events: [],
      personFilters: [],
      pageFilters: [],
      anyOf: null,
    });
    return { selected: found, isMatch: false };
  });

export const listRecordings = (
  { projectId, timezone, lane }: InTimezone & { readonly lane: Lane },
  query: ListRecordingsQuery,
) =>
  Effect.gen(function* listRecordingPage() {
    const now = yield* Clock.currentTimeMillis;
    const { limit, offset } = pageOf(query, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const sessionIds = (query.session_ids ?? []).map((id) =>
      sessionIdOf(cleanText(id)),
    );
    const personUuid = query.person_uuid ?? null;
    if (personUuid !== null && !isUuid(personUuid)) {
      return yield* invalidInput(
        `'${personUuid}' isn't a person UUID. Enter a full UUID.`,
        "person_uuid",
      );
    }
    const unencodable = unencodableEvent(query.events ?? []);
    if (unencodable !== undefined) {
      return yield* invalidInput(unencodable, "events");
    }
    const { order = "start_time" } = query;
    const byCursor = query.offset === undefined;
    const after = byCursor
      ? yield* decodeCursor(query.after ?? "", order)
      : null;
    const selectedId = sessionIdOf(cleanText(query.session_recording_id ?? ""));
    const isNoneAsked = query.session_ids?.length === 0;
    if (isNoneAsked && selectedId === "") {
      return { results: [], has_next: false, version: 4 };
    }
    const pinned = sessionIds.length > 0;
    const isDated = !pinned || query.filter_session_ids_by_date === true;
    const since = yield* dayStartOf(
      "date_from",
      query.date_from ?? DEFAULT_DATE_FROM,
      { now, timezone },
    );
    const from = isDated ? since : null;
    const until =
      query.date_to === undefined
        ? isoAt(now)
        : yield* dayEndOf("date_to", query.date_to, { now, timezone });
    const to = isDated ? until : null;
    const filters = yield* filtersOf(projectId, query);
    const request: RecordingPageRequest = {
      projectId,
      lane,
      now: isoAt(now),
      from,
      to,
      personUuid,
      distinctIds: (query.distinct_ids ?? []).map((id) => cleanText(id)),
      sessionIds,
      events: (query.events ?? []).map((each) => each.id),
      ...filters,
      operand: query.operand ?? "AND",
      eventsFrom: dayAway(since, -1),
      eventsTo: query.date_to === undefined ? null : dayAway(until, 1),
      order,
      direction: query.order_direction ?? "DESC",
      after,
      limit: limit + 1,
      offset,
    };
    const { selected, isMatch } =
      selectedId === ""
        ? { selected: [], isMatch: true }
        : yield* readablePattern(
            selectedRecording(
              {
                ...request,
                sessionIds: [selectedId],
                after: null,
                limit: 1,
                offset: 0,
              },
              { from: since, to: until },
              query.session_ids === undefined ||
                sessionIds.includes(selectedId),
            ),
          );
    const { found, isCut } = isNoneAsked
      ? NOTHING
      : yield* readablePattern(recordingPage(request));
    const read = found.slice(0, limit);
    if (isCut && !byCursor && read.length < limit) {
      return yield* invalidInput(
        `The persons of these recordings are too large for one page. Set limit to ${read.length} or less, or leave out offset and use next_cursor.`,
        "limit",
      );
    }
    const last =
      read.findLast(({ person }) => person !== undefined) ?? read.at(-1);
    const page = [
      ...selected,
      ...read.filter(({ row }) => row.sessionId !== selected[0]?.row.sessionId),
    ].filter(({ person }) => person !== undefined);
    const position = new Map(sessionIds.map((id, index) => [id, index]));
    const shown = pinned
      ? page.toSorted(
          (left, right) =>
            (position.get(left.row.sessionId) ?? -1) -
            (position.get(right.row.sessionId) ?? -1),
        )
      : page;
    const hasNext = isCut || found.length > limit;
    return {
      results: shown.map(({ row, summary, person }) =>
        recordingBody(row, summary, person, now, {
          activityScore: Option.isSome(summary) ? row.activityScore : null,
          isMatch: isMatch || row.sessionId !== selected[0]?.row.sessionId,
        }),
      ),
      has_next: hasNext,
      version: 4,
      ...(byCursor && hasNext && last !== undefined
        ? {
            next_cursor: encodeCursor(order, {
              value: last.row.orderValue,
              sessionId: last.row.sessionId,
            }),
          }
        : {}),
    };
  });
