import { Clock, Effect, Option } from "effect";

import { Persons } from "../../persons/persons.ts";
import type { GroupReassignment } from "../hawkql/compile/index.ts";
import { groupTypeSpans } from "../hawkql/compile/schema.ts";
import { groupLayoutOf } from "../hawkql/execute.ts";
import { isUuid } from "../lib/ids.ts";
import { readEvents, readTogether } from "../storage/basin-reader.ts";
import { withGroupIndexes } from "../storage/group-rows.ts";
import { receivedBy } from "../storage/person-identity.ts";
import {
  eventTime,
  pageIssues,
  eventQuery,
  eventProperties,
  incompleteEvents,
} from "./basin-events.ts";
import type { EventsRequest } from "./basin-events.ts";
import type { ProjectCaller } from "./envelope.ts";
import { elementsOf } from "./event-elements.ts";
import {
  BEFORE_SLACK_MS,
  eventFilters,
  eventPage,
  includesPerson,
  timeParam,
} from "./events-params.ts";
import { LAKE_ANSWERS } from "./lake-answers.ts";
import { searchOf } from "./pagination.ts";
import { boundedLakeRead, laneOf } from "./query-slots.ts";
import { shrinkingPage } from "./shrinking-page.ts";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const DEFAULT_AFTER_MS = 24 * 60 * 60 * 1000;
const PAGE_BYTES = 16 * 1024 * 1024;
const PERSON_BYTES = 4 * 1024 * 1024;

interface EventRow {
  uuid: string;
  event: string;
  distinctId: string;
  properties: Readonly<Record<string, unknown>>;
  timestamp: string;
  person: Readonly<Record<string, unknown>> | null;
  elements: ReturnType<typeof elementsOf>;
  elementsChain: string;
  fetched: number;
}

const typeIndexesAt = (
  projectId: number,
  groups: {
    readonly groupTypes: readonly (string | undefined)[];
    readonly groupReassignments: readonly GroupReassignment[];
  },
  receivedAt: string,
): ReadonlyMap<string, number> =>
  new Map(
    groups.groupTypes.flatMap((current, index) => {
      if (current === undefined) {
        return [];
      }
      const span = groupTypeSpans(
        index,
        current,
        groups.groupReassignments,
      ).find(
        ({ until }) =>
          until === undefined || Date.parse(receivedAt) < Date.parse(until),
      );
      return span === undefined ? [] : [[`${projectId}:${span.type}`, index]];
    }),
  );

const withGroupColumns = (
  projectId: number,
  properties: Readonly<Record<string, unknown>>,
  indexes: ReadonlyMap<string, number>,
): Readonly<Record<string, unknown>> => {
  const groups = properties["$groups"];
  if (
    properties["$process_person_profile"] === false ||
    typeof groups !== "object" ||
    groups === null ||
    Array.isArray(groups)
  ) {
    return properties;
  }
  const [row] = withGroupIndexes(
    [{ project_id: projectId, properties, groups: { ...groups } }],
    indexes,
  );
  return row?.properties ?? properties;
};

const bytes = (value: string) => new TextEncoder().encode(value).length;
const findEvents = (page: EventsRequest) =>
  Effect.gen(function* () {
    const people = yield* Persons;
    const owner = page.personUuid ?? page.personPk;
    const personKey =
      owner === null
        ? undefined
        : Option.getOrNull(yield* people.eventKey(page.projectId, owner));
    if (personKey === null) {
      return [];
    }
    const { rows } = yield* readEvents(
      page.projectId,
      eventQuery(page, personKey),
      { scope: "events", range: { lower: page.after, upper: page.before } },
    );
    const unique = [
      ...new Set(
        rows.flatMap((item) =>
          typeof item["distinct_id"] === "string" ? [item["distinct_id"]] : [],
        ),
      ),
    ];
    const found =
      page.includePerson && unique.length > 0
        ? yield* people.eventPeople(page.projectId, unique)
        : [];
    const persons = new Map(
      found.map((item) => [item.distinctId, item.person]),
    );
    const retiredThrough = new Map(
      found.flatMap((item) =>
        item.retiredThrough === null
          ? []
          : [[item.distinctId, item.retiredThrough] as const],
      ),
    );
    const issues = yield* pageIssues(page.projectId, rows);
    const groups =
      rows.length === 0
        ? { groupTypes: [], groupReassignments: [] }
        : yield* groupLayoutOf(page.projectId);
    const result: EventRow[] = [];
    let size = 0;
    for (const row of rows) {
      const { uuid, event, distinct_id: distinctId } = row;
      const timestamp = eventTime(row["timestamp"]);
      if (
        typeof uuid !== "string" ||
        !isUuid(uuid) ||
        typeof event !== "string" ||
        typeof distinctId !== "string" ||
        timestamp === null
      ) {
        return yield* incompleteEvents();
      }
      const receivedAt = eventTime(row["received_at"]);
      if (receivedAt === null) {
        return yield* incompleteEvents();
      }
      const stored = withGroupColumns(
        page.projectId,
        yield* eventProperties(row["properties"]),
        typeIndexesAt(page.projectId, groups, receivedAt),
      );
      const fingerprint = row["fingerprint"];
      let properties = stored;
      if (event === "$exception") {
        const {
          $exception_issue_id: _id,
          $exception_fingerprint: _key,
          $exception_fingerprint_record: record,
          ...rest
        } = stored;
        properties =
          typeof fingerprint === "string"
            ? {
                ...rest,
                $exception_fingerprint: fingerprint,
                $exception_fingerprint_record: record,
                $exception_issue_id: issues.get(fingerprint),
              }
            : rest;
      }
      const erasedAt = retiredThrough.get(distinctId);
      let person =
        erasedAt !== undefined && receivedBy(receivedAt, erasedAt)
          ? null
          : (persons.get(distinctId) ?? null);
      const personBytes = person === null ? 0 : bytes(JSON.stringify(person));
      if (personBytes > PERSON_BYTES && person !== null) {
        person = {
          ...person,
          properties: { $openhawk_omitted_bytes: personBytes },
        };
      }
      const chain = properties["$elements_chain"];
      const elementsChain = typeof chain === "string" ? chain : "";
      const elements = elementsOf(elementsChain);
      size +=
        bytes(JSON.stringify(elements)) +
        bytes(event) +
        bytes(distinctId) +
        bytes(JSON.stringify(properties)) +
        (personBytes > PERSON_BYTES ? 0 : personBytes);
      if (size > PAGE_BYTES && result.length > 0) {
        break;
      }
      result.push({
        uuid,
        event,
        distinctId,
        timestamp,
        properties,
        person,
        elements,
        elementsChain,
        fetched: rows.length,
      });
    }
    return result;
  }).pipe(readTogether(page.projectId));

const postHogTimestamp = (text: string): string =>
  `${text.replace(/\.0{6}$/u, "")}+00:00`;

const toEvent = (row: EventRow) => ({
  id: row.uuid,
  distinct_id: row.distinctId,
  properties: row.properties,
  event: row.event,
  timestamp: postHogTimestamp(row.timestamp),
  person: row.person,
  elements: row.elements,
  elements_chain: row.elementsChain,
});

const justAfter = (timestamp: string): string => {
  const micros = Number(timestamp.slice(20)) + 1;
  const carried = micros === 1_000_000 ? 1000 : 0;
  const second = Date.parse(`${timestamp.slice(0, 19)}Z`) + carried;
  return `${new Date(second).toISOString().slice(0, 19)}.${String(micros % 1_000_000).padStart(6, "0")}+00:00`;
};

const nextLink = (
  url: URL,
  { after, before, offset }: Pick<EventsRequest, "after" | "before" | "offset">,
  page: readonly EventRow[],
  last: EventRow,
) => {
  const link = new URL(url);
  const tied = page.filter((row) => row.timestamp === last.timestamp).length;
  const resumesAt = justAfter(last.timestamp);
  const skippedMayTie = offset > 0 && tied === page.length;
  link.searchParams.set("after", after);
  link.searchParams.set("before", skippedMayTie ? before : resumesAt);
  link.searchParams.set("offset", String(skippedMayTie ? offset + tied : tied));
  return link.toString();
};

const pageOfEvents = (
  request: Omit<EventsRequest, "limit">,
  limit: number,
  { caller }: Pick<ProjectCaller["Service"], "caller">,
) =>
  Effect.gen(function* readEventPage() {
    const { size, rows } = yield* boundedLakeRead(
      request.projectId,
      laneOf(caller),
      shrinkingPage(limit, (wanted) =>
        findEvents({ ...request, limit: wanted + 1 }),
      ).pipe(Effect.catchTags(LAKE_ANSWERS)),
    );
    const page = rows.slice(0, size);
    return { page, hasMore: (rows[0]?.fetched ?? 0) > page.length };
  });

const orNull = <Value>(value: Value | "" | undefined) =>
  value === undefined || value === "" ? null : value;

export const listEventsAnswer = (
  _request: unknown,
  { caller, projectId, timezone, url }: ProjectCaller["Service"],
) =>
  Effect.gen(function* listEventPage() {
    const filters = yield* eventFilters(searchOf(url));
    const now = yield* Clock.currentTimeMillis;
    const before =
      filters.before === undefined || filters.before === ""
        ? new Date(now + BEFORE_SLACK_MS).toISOString()
        : yield* timeParam("before", filters.before, { now, timezone });
    const after =
      filters.after === undefined || filters.after === ""
        ? new Date(Date.parse(before) - DEFAULT_AFTER_MS).toISOString()
        : yield* timeParam("after", filters.after, { now, timezone });
    const sent = yield* eventPage(searchOf(url));
    const limit = Math.min(
      Number(orNull(sent.limit) ?? DEFAULT_LIMIT),
      MAX_LIMIT,
    );
    const person = orNull(sent.person_id);
    const personUuid = person !== null && isUuid(person) ? person : null;
    const request = {
      projectId,
      before,
      after,
      event: orNull(filters.event),
      distinctId: filters.distinct_id ?? null,
      personUuid,
      personPk: personUuid === null ? person : null,
      includePerson: includesPerson(url),
      offset: Number(sent.offset ?? 0),
    };
    const { page, hasMore } = yield* pageOfEvents(request, limit, { caller });
    const last = page.at(-1);
    return {
      next:
        hasMore && last !== undefined
          ? nextLink(url, request, page, last)
          : null,
      results: page.map((row) => toEvent(row)),
    };
  });
