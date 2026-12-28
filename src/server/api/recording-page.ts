import { Effect, Option } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import type { Lane } from "../../query-slots/query-slots.ts";
import { isStoredOrder, Recordings } from "../../recordings/recordings.ts";
import type {
  AnyOf,
  ListedRow,
  RecordingPage,
} from "../../recordings/recordings.ts";
import { jsonBytes } from "../lib/bytes.ts";
import { readEvents, readTogether } from "../storage/basin-reader.ts";
import { incompleteEvents } from "./basin-events.ts";
import { LAKE_ANSWERS } from "./lake-answers.ts";
import {
  boundedLakeRead,
  boundedPersonQuery,
  orTimedOut,
} from "./query-slots.ts";
import type { OPERANDS } from "./recording-events.ts";
import { recordingPeople } from "./recording-metadata.ts";
import type { RecordingPerson } from "./recording-metadata.ts";

export interface RecordingPageRequest extends Omit<RecordingPage, "anyOf"> {
  readonly lane: Lane;
  readonly anyOf: Omit<AnyOf, "sessionIds"> | null;
  readonly events: readonly (string | null)[];
  readonly operand: (typeof OPERANDS)[number];
  readonly eventsFrom: string;
  readonly eventsTo: string | null;
}

const MAX_SESSIONS = 10_000;
const SESSIONS_PER_READ = 500;
const PEOPLE_BYTES = 16 * 1024 * 1024;
const PEOPLE_AT_ONCE = 64;

const TOO_MANY_TO_SEARCH =
  "This project has too many recordings to search them all in time, so there may be matches that weren't found. Choose a shorter date range, or list one person's recordings with person_uuid.";

const at = (time: string) => `CAST(${sqlString(time)} AS TIMESTAMP)`;
export const sessionQuery = (
  page: Pick<
    RecordingPageRequest,
    "events" | "eventsFrom" | "eventsTo" | "now" | "operand"
  >,
  among?: readonly string[],
) => {
  const names = [...new Set(page.events.filter((name) => name !== null))];
  const all = page.operand === "AND";
  const filter = names.length > 0 && (all || !page.events.includes(null));

  return `SELECT session_id FROM events WHERE session_id IS NOT NULL
 AND timestamp >= ${at(page.eventsFrom)} AND timestamp <= ${at(page.now)}
 ${page.eventsTo === null ? "" : `AND timestamp <= ${at(page.eventsTo)}`}
 ${filter ? `AND event IN (${names.map((name) => sqlString(name)).join(",")})` : ""}
 ${among === undefined ? "" : `AND session_id IN (${among.map((id) => sqlString(id)).join(",")})`}
 GROUP BY session_id
 ${filter && all ? `HAVING count(DISTINCT event) = ${names.length}` : ""}
 LIMIT ${MAX_SESSIONS}`;
};

const sessionsWithEvents = (
  page: RecordingPageRequest,
  among?: readonly string[],
) =>
  Effect.gen(function* () {
    const { rows } = yield* readEvents(
      page.projectId,
      sessionQuery(page, among),
      {
        scope: "events",
        range: { lower: page.eventsFrom, upper: page.now },
      },
    );
    const sessions: string[] = [];
    for (const row of rows) {
      if (typeof row["session_id"] !== "string") {
        return yield* incompleteEvents();
      }
      sessions.push(row["session_id"]);
    }
    return sessions;
  });

const findRecordings = (page: RecordingPage) =>
  Effect.gen(function* () {
    const find = (yield* Recordings).page(page);
    return yield* (
      page.distinctIds.length > 0 ||
      page.personFilters.length > 0 ||
      page.pageFilters.length > 0 ||
      page.anyOf !== null ||
      !isStoredOrder(page.order)
        ? boundedPersonQuery(page.projectId, find)
        : find
    ).pipe(orTimedOut(TOO_MANY_TO_SEARCH));
  });

const matchingAmong = (
  page: RecordingPageRequest,
  candidates: readonly ListedRow[],
) =>
  Effect.gen(function* () {
    const ids = candidates.map(({ sessionId }) => sessionId);
    const sessionIds = yield* sessionsWithEvents(page, ids);
    if (page.anyOf === null) {
      const matched = new Set(sessionIds);
      return candidates.filter(({ sessionId }) => matched.has(sessionId));
    }
    return yield* findRecordings({
      ...page,
      sessionIds: ids,
      anyOf: { ...page.anyOf, sessionIds },
      after: null,
      limit: ids.length,
      offset: 0,
    });
  });

const searchedInParts = (page: RecordingPageRequest) =>
  Effect.gen(function* () {
    const wanted = page.offset + page.limit;
    const found = new Map<string, ListedRow>();
    let { after } = page;
    let isMore = true;
    while (isMore && found.size < wanted) {
      const candidates: readonly ListedRow[] = yield* findRecordings({
        ...page,
        anyOf: null,
        after,
        limit: SESSIONS_PER_READ,
        offset: 0,
      });
      const last = candidates.at(-1);
      isMore = last !== undefined;
      if (last !== undefined) {
        after = { value: last.orderValue, sessionId: last.sessionId };
        for (const row of yield* matchingAmong(page, candidates)) {
          found.set(row.sessionId, row);
        }
      }
    }
    return [...found.values()].slice(page.offset, wanted);
  });

const findWithEvents = (page: RecordingPageRequest) =>
  Effect.gen(function* () {
    const { anyOf } = page;
    if (page.sessionIds.length > 0) {
      return yield* searchedInParts(page);
    }
    const sessionIds = yield* sessionsWithEvents(page);
    if (sessionIds.length >= MAX_SESSIONS) {
      return yield* searchedInParts(page);
    }
    if (anyOf !== null) {
      return yield* findRecordings({
        ...page,
        anyOf: { ...anyOf, sessionIds },
      });
    }
    return sessionIds.length === 0
      ? []
      : yield* findRecordings({ ...page, anyOf, sessionIds });
  }).pipe(readTogether(page.projectId), Effect.catchTags(LAKE_ANSWERS));

const peopleThatFit = (projectId: number, rows: readonly ListedRow[]) =>
  Effect.gen(function* () {
    const people = new Map<string, RecordingPerson>();
    let bytes = 0;
    let read = 0;
    let next = PEOPLE_AT_ONCE;
    while (read < rows.length && bytes < PEOPLE_BYTES) {
      const batch = rows.slice(read, read + next);
      const found = yield* recordingPeople(projectId, batch);
      for (const { sessionId } of batch) {
        const person = found.get(sessionId);
        const size = person === undefined ? 0 : jsonBytes(person);
        if (people.size > 0 && bytes + size > PEOPLE_BYTES) {
          return { people, read };
        }
        if (person !== undefined) {
          people.set(sessionId, person);
        }
        bytes += size;
        read += 1;
      }
      next = Math.min(
        PEOPLE_AT_ONCE,
        Math.ceil((PEOPLE_BYTES - bytes) / Math.max(1, bytes / read)),
      );
    }
    return { people, read };
  });

export const recordingPage = Effect.fn("recordingPage")(function* recordingPage(
  page: RecordingPageRequest,
) {
  const { anyOf } = page;
  const found =
    page.events.length > 0
      ? yield* boundedLakeRead(page.projectId, page.lane, findWithEvents(page))
      : yield* findRecordings({
          ...page,
          anyOf: anyOf === null ? null : { ...anyOf, sessionIds: [] },
        });
  const recordings = yield* Recordings;
  const sessions = found.map((row) => row.sessionId);
  const summaries = yield* recordings.summaries(page.projectId, sessions);
  const { people, read } = yield* peopleThatFit(page.projectId, found);
  const bySession = new Map(
    summaries.map((summary) => [summary.sessionId, summary]),
  );
  return {
    isCut: read < found.length,
    found: found.slice(0, read).map((row) => ({
      row,
      summary: Option.fromUndefinedOr(bySession.get(row.sessionId)),
      person: people.get(row.sessionId),
    })),
  };
});
