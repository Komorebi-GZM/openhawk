import { Effect, Option, Schema } from "effect";

import { Persons } from "../../persons/persons.ts";
import type {
  PersonFilter,
  PersonPage,
  PersonRow,
} from "../../persons/persons.ts";
import { isUuid, matches } from "../lib/ids.ts";
import { truthy } from "./drf.ts";
import { boundedPersonQuery, orTimedOut } from "./query-slots.ts";
import { iso, storedProperties } from "./row-schemas.ts";

const isEmailLike = matches(
  Schema.String.check(Schema.isPattern(/^[^@\s]+@[^@\s]+\.[^@\s]+$/u)).pipe(
    Schema.brand("EmailLike"),
  ),
);

export interface PersonRecord {
  readonly id: number;
  readonly uuid: string;
  readonly name: string;
  readonly distinct_ids: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
  readonly created_at: string;
  readonly last_seen_at: string | null;
}

export interface ListedPerson {
  readonly type: "person";
  readonly id: string;
  readonly uuid: string;
  readonly created_at: string;
  readonly last_seen_at: string | null;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly is_identified: boolean;
  readonly name: string;
  readonly distinct_ids: readonly string[];
  readonly matched_recordings: readonly never[];
  readonly value_at_data_point: null;
}

const TOO_MANY_TO_SEARCH =
  "This project has too many people to search them all in time, so there may be matches that weren't found. To find one person, filter by their exact distinct_id, or open them by their ID.";
const TOO_MANY_TO_COUNT =
  "This project has too many people to count the matching ones in time. Leave out include_total, or filter by an exact distinct_id.";

const ANONYMOUS = /^(?:[a-z0-9]+-){4}[a-z0-9]+$/u;

const identifiedFirst = (distinctIds: readonly string[]): string[] =>
  distinctIds.toSorted(
    (left, right) =>
      Number(ANONYMOUS.test(left)) - Number(ANONYMOUS.test(right)),
  );

const DEFAULT_DISPLAY_NAME_PROPERTIES = ["email", "name", "username"];
const decodeStrings = Schema.decodeUnknownOption(Schema.Array(Schema.String));

const displayName = (
  row: Pick<PersonRow, "properties" | "pk" | "displayNameProperties">,
  distinctIds: readonly string[],
): string => {
  const fields = storedProperties(row.properties);
  const keys = Option.getOrElse(
    decodeStrings(row.displayNameProperties),
    () => DEFAULT_DISPLAY_NAME_PROPERTIES,
  );
  const named = (keys.length > 0 ? keys : DEFAULT_DISPLAY_NAME_PROPERTIES)
    .map((key) => fields[key])
    .find((value) => truthy(value));
  if (named !== undefined) {
    return typeof named === "string" ? named : JSON.stringify(named);
  }
  return identifiedFirst(distinctIds)[0] ?? String(row.pk);
};

const toRecord = (row: PersonRow): PersonRecord => {
  const distinctIds = identifiedFirst(row.distinctIds);
  return {
    id: row.pk,
    uuid: row.id,
    name: displayName(row, distinctIds),
    distinct_ids: distinctIds,
    properties: storedProperties(row.properties),
    created_at: iso(row.createdAt),
    last_seen_at: row.lastSeenAt === null ? null : iso(row.lastSeenAt),
  };
};

const toListed = (row: PersonRow): ListedPerson => {
  const record = toRecord(row);
  return {
    type: "person",
    id: record.uuid,
    uuid: record.uuid,
    created_at: record.created_at,
    last_seen_at: record.last_seen_at,
    properties: record.properties,
    is_identified: row.isIdentified,
    name: record.name,
    distinct_ids: record.distinct_ids,
    matched_recordings: [],
    value_at_data_point: null,
  };
};

const recordingPersonOf = (
  row: PersonRow,
  distinctId: string,
): PersonRecord => ({
  ...toRecord(row),
  name: displayName(row, [distinctId]),
  distinct_ids: [distinctId],
});

export const personsByDistinctId = Effect.fn("personsByDistinctId")(
  function* personsByDistinctId(
    projectId: number,
    distinctIds: readonly string[],
  ) {
    const people = yield* Persons;
    const rows = yield* people.byDistinctIds(projectId, distinctIds);
    const asked = new Set(distinctIds);
    const found = new Map<string, PersonRecord>();
    for (const row of rows) {
      for (const distinctId of row.distinctIds) {
        if (asked.has(distinctId)) {
          found.set(distinctId, recordingPersonOf(row, distinctId));
        }
      }
    }
    return found;
  },
);

export const personPage = Effect.fn("personPage")(function* personPage(
  projectId: number,
  page: PersonPage,
) {
  const people = yield* Persons;
  const rows = yield* boundedPersonQuery(
    projectId,
    people.page(projectId, page),
  ).pipe(orTimedOut(TOO_MANY_TO_SEARCH));
  return rows.map((row) => toListed(row));
});

export const personCount = Effect.fn("personCount")(function* personCount(
  projectId: number,
  filter: PersonFilter,
) {
  const people = yield* Persons;
  return yield* boundedPersonQuery(
    projectId,
    people.count(projectId, filter),
  ).pipe(orTimedOut(TOO_MANY_TO_COUNT));
});

export const personById = Effect.fn("personById")(function* personById(
  projectId: number,
  personId: string,
) {
  const people = yield* Persons;
  return Option.map(yield* people.get(projectId, personId), toRecord);
});

export const exactIdentifierHits = Effect.fn("exactIdentifierHits")(
  function* exactIdentifierHits(projectId: number, term: string) {
    const hits = new Map<string, string[]>();
    if (!isUuid(term) && !isEmailLike(term)) {
      return hits;
    }
    const people = yield* Persons;
    for (const row of yield* people.identifierHits(projectId, term)) {
      hits.set(row.id, [...(hits.get(row.id) ?? []), row.field]);
    }
    return hits;
  },
);
