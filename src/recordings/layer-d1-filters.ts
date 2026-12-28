import { and, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, identity, Schema } from "effect";

import { valuesOf } from "../db/d1.ts";
import type { ScanSteps } from "../db/d1.ts";
import {
  every,
  mayHoldText,
  mayPass,
  mayPassAny,
  passingAll,
  passingAny,
  PREFILTERS,
  some,
} from "../persons/layer-d1-filters.ts";
import {
  PickedProperties,
  propertiesOf,
} from "../persons/layer-d1-properties.ts";
import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { DISTINCT_ID, heldByAny } from "../server/api/person-filters.ts";
import { ListedRow } from "./recordings.ts";
import type { AnyOf, RecordingPage } from "./recordings.ts";

export const Tested = Schema.Struct({
  sessionId: ListedRow.fields.sessionId,
  distinctId: ListedRow.fields.distinctId,
  orderValue: ListedRow.fields.orderValue,
  picked: PickedProperties,
  urls: Schema.fromJsonString(Schema.Array(Schema.String)),
  ids: Schema.fromJsonString(Schema.Array(Schema.String)),
});
export type Tested = typeof Tested.Type;

export const OWNER = sql`coalesce(p.properties, '{}')`;

const urlsOf = (condition: SQL | undefined) => sql`session_recording_blocks u
  where ${and(
    sql`u.project_id = r.project_id and u.session_id = r.session_id
      and u.first_url is not null`,
    condition,
  )}`;

const mayMatch = (filter: PersonPropertyFilter) =>
  mayHoldText(filter, sql`u.first_url`);

const idsOf = (condition: SQL | undefined) => sql`person_distinct_ids own
  where ${and(sql`own.person_id = pd.person_id`, condition)}`;

const mayBeCalled = (filter: PersonPropertyFilter) =>
  sql`(${mayHoldText(filter, sql`r.distinct_id`)}
    or exists (select 1 from ${idsOf(mayHoldText(filter, sql`own.distinct_id`))}))`;

const byId = ({ key }: PersonPropertyFilter) => key === DISTINCT_ID;
const byProperty = ({ key }: PersonPropertyFilter) => key !== DISTINCT_ID;

export const mayBeOwned = (page: RecordingPage) => {
  const filters = page.personFilters;
  return and(
    mayPass(
      OWNER,
      filters.filter((filter) => byProperty(filter)),
    ),
    ...filters
      .filter((filter) => byId(filter) && !heldByAny(filter).negated)
      .slice(0, PREFILTERS)
      .map((filter) => mayBeCalled(filter)),
  );
};

export const mayBeAny = ({ personFilters, pageFilters, sessionIds }: AnyOf) => {
  const filters = [...personFilters, ...pageFilters];
  const isTestable =
    filters.length <= PREFILTERS &&
    filters.every((filter) => !heldByAny(filter).negated);
  return isTestable
    ? or(
        sessionIds.length === 0
          ? undefined
          : sql`r.session_id in ${valuesOf(sessionIds)}`,
        ...personFilters
          .filter((filter) => byId(filter))
          .map((filter) => mayBeCalled(filter)),
        mayPassAny(
          OWNER,
          personFilters.filter((filter) => byProperty(filter)),
        ),
        pageFilters.length === 0
          ? undefined
          : sql`exists (select 1 from ${urlsOf(
              or(...pageFilters.map((filter) => mayMatch(filter))),
            )})`,
      )
    : undefined;
};

export const personFiltersOf = ({ personFilters, anyOf }: RecordingPage) => [
  ...personFilters,
  ...(anyOf?.personFilters ?? []),
];

export const pageFiltersOf = ({ pageFilters, anyOf }: RecordingPage) => [
  ...pageFilters,
  ...(anyOf?.pageFilters ?? []),
];

export const mayVisit = (page: RecordingPage) =>
  page.pageFilters
    .map((each) => heldByAny(each))
    .filter(({ negated }) => !negated)
    .slice(0, PREFILTERS)
    .map(
      ({ filter }) => sql`exists (select 1 from ${urlsOf(mayMatch(filter))})`,
    );

export const testedUrls = (page: RecordingPage) => {
  const filters = pageFiltersOf(page);
  return filters.length === 0
    ? sql`'[]'`
    : sql`(select json_group_array(distinct u.first_url) from ${urlsOf(
        filters.length > PREFILTERS
          ? undefined
          : or(...filters.map((each) => mayMatch(heldByAny(each).filter))),
      )})`;
};

export const testedIds = (page: RecordingPage) => {
  const filters = personFiltersOf(page).filter((filter) => byId(filter));
  return filters.length === 0
    ? sql`'[]'`
    : sql`(select json_group_array(own.distinct_id) from ${idsOf(
        filters.length > PREFILTERS
          ? undefined
          : or(
              ...filters.map((each) =>
                mayHoldText(heldByAny(each).filter, sql`own.distinct_id`),
              ),
            ),
      )})`;
};

const heldByOne = (each: PersonPropertyFilter) => {
  const { filter, negated } = heldByAny(each);
  const passes = passingAll([filter]);
  return (texts: readonly string[], steps: ScanSteps) =>
    Effect.map(
      some(texts, (text) => passes({ [filter.key]: text }, steps)),
      (held) => held !== negated,
    );
};

const passingEither = ({ anyOf }: RecordingPage) => {
  if (anyOf === null) {
    return () => Effect.succeed(true);
  }
  const sessions = new Set(anyOf.sessionIds);
  const owned = passingAny(
    anyOf.personFilters.filter((filter) => byProperty(filter)),
  );
  const called = anyOf.personFilters
    .filter((filter) => byId(filter))
    .map((each) => heldByOne(each));
  const visits = anyOf.pageFilters.map((each) => heldByOne(each));
  return (
    { sessionId, distinctId, urls, ids }: Tested,
    properties: Readonly<Record<string, unknown>>,
    steps: ScanSteps,
  ) =>
    some(
      [
        Effect.succeed(sessions.has(sessionId)),
        owned(properties, steps),
        some(called, (holds) => holds([distinctId, ...ids], steps)),
        some(visits, (visited) => visited(urls, steps)),
      ],
      identity,
    );
};

export const passing = (page: RecordingPage) => {
  const owned = passingAll(
    page.personFilters.filter((filter) => byProperty(filter)),
  );
  const called = page.personFilters
    .filter((filter) => byId(filter))
    .map((each) => heldByOne(each));
  const visits = page.pageFilters.map((each) => heldByOne(each));
  const either = passingEither(page);
  return (row: Tested, steps: ScanSteps) => {
    const properties = propertiesOf(row.picked);
    const ids = [row.distinctId, ...row.ids];
    return every(
      [
        owned(properties, steps),
        every(called, (holds) => holds(ids, steps)),
        every(visits, (visited) => visited(row.urls, steps)),
        either(row, properties, steps),
      ],
      identity,
    );
  };
};
