import { and, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { scanPace, scanSteps, unindexed, valuesOf } from "../db/d1.ts";
import type { D1 } from "../db/d1.ts";
import { timeCursor } from "../db/time-cursor.ts";
import { readablePatterns } from "../persons/layer-d1-filters.ts";
import { pickedFrom } from "../persons/layer-d1-properties.ts";
import type { RecordingOrder } from "../server/api/recording-order.ts";
import {
  mayBeAny,
  mayBeOwned,
  mayVisit,
  OWNER,
  pageFiltersOf,
  passing,
  personFiltersOf,
  Tested,
  testedIds,
  testedUrls,
} from "./layer-d1-filters.ts";
import { isStoredOrder, ListedRow } from "./recordings.ts";
import type { RecordingPage, StoredOrder } from "./recordings.ts";

const DAY_MS = 86_400_000;

export const kept = sql`not exists (select 1 from replay_erasures d
  where d.project_id = r.project_id and d.session_id = r.session_id)`;

const Scanned = Schema.Struct({
  ...Tested.fields,
  isListed: Schema.BooleanFromBit,
  isLast: Schema.BooleanFromBit,
});

const Candidate = Schema.Struct({ ...ListedRow.fields, ...Tested.fields });

const OWNER_JOINS = sql`left join person_distinct_ids pd
    on pd.project_id = r.project_id and pd.distinct_id = r.distinct_id
  left join persons p on p.id = pd.person_id
    and p.project_id = pd.project_id`;

const isNamed = (page: RecordingPage) =>
  page.personUuid !== null ||
  page.distinctIds.length > 0 ||
  page.sessionIds.length > 0;

const timeOf = (page: RecordingPage, column: SQL) =>
  isNamed(page) ? unindexed(column) : column;

const inRange = (page: RecordingPage) => {
  const startedAt = timeOf(page, sql`r.first_timestamp`);
  return and(
    sql`r.project_id = ${page.projectId}`,
    page.from === null ? undefined : sql`${startedAt} >= ${page.from}`,
    page.to === null ? undefined : sql`${startedAt} <= ${page.to}`,
  );
};

const matching = (page: RecordingPage) => {
  const { projectId, personUuid, distinctIds } = page;
  return and(
    inRange(page),
    kept,
    sql`${unindexed(sql`r.expires_at`)} >= ${page.now}`,
    personUuid === null && distinctIds.length === 0
      ? undefined
      : sql`r.distinct_id in (
          select value from json_each(${JSON.stringify(distinctIds)})
          union
          select distinct_id from person_distinct_ids
          where ${unindexed(sql`project_id`)} = ${projectId} and person_id in (
            select person_id from person_distinct_ids
            where project_id = ${projectId}
              and distinct_id in ${valuesOf(distinctIds)}
            union all select ${personUuid?.toLowerCase() ?? null}))`,
    page.sessionIds.length === 0
      ? undefined
      : sql`r.session_id in ${valuesOf(page.sessionIds)}`,
    mayBeOwned(page),
    ...mayVisit(page),
    page.anyOf === null ? undefined : mayBeAny(page.anyOf),
  );
};

const DURATION = sql`(unixepoch(r.last_timestamp) - unixepoch(r.first_timestamp))`;

const STORED: Readonly<Record<StoredOrder, SQL>> = {
  start_time: sql`r.first_timestamp`,
  duration: DURATION,
  recording_ttl: sql`r.expires_at`,
};

const COLUMN: Readonly<Record<RecordingOrder, SQL>> = {
  start_time: sql`"startUs"`,
  duration: sql`duration`,
  inactive_seconds: sql`"inactiveSeconds"`,
  active_seconds: sql`"activeSeconds"`,
  console_error_count: sql`"consoleErrorCount"`,
  click_count: sql`"clickCount"`,
  keypress_count: sql`"keypressCount"`,
  mouse_activity_count: sql`"mouseActivityCount"`,
  activity_score: sql`"activityScore"`,
  recording_ttl: sql`"recordingTtl"`,
};

const needsTest = (page: RecordingPage) =>
  page.personFilters.length > 0 ||
  page.pageFilters.length > 0 ||
  page.anyOf !== null;

const daysTo = (page: RecordingPage) =>
  Math.floor(Date.parse(page.now) / DAY_MS);

const storedValue = (page: RecordingPage): Record<StoredOrder, SQL> => ({
  start_time: sql`cast(round(unixepoch(r.first_timestamp, 'subsec') * 1000)
    as integer) * 1000`,
  duration: DURATION,
  recording_ttl: sql`unixepoch(r.expires_at) / 86400 - ${daysTo(page)}`,
});

const directionOf = (page: RecordingPage) =>
  page.direction === "DESC" ? sql`desc` : sql`asc`;

const beyond = (page: RecordingPage, position: SQL, bound: SQL) =>
  page.direction === "DESC"
    ? sql`${position} < ${bound}`
    : sql`${position} > ${bound}`;

const storedCursor = (page: RecordingPage, order: StoredOrder) => {
  if (page.after === null) {
    return sql`true`;
  }
  const { value, sessionId } = page.after;
  const bound = {
    start_time: () => timeCursor(value / 1000, sessionId),
    recording_ttl: () =>
      timeCursor(
        (daysTo(page) + Math.ceil(value)) * DAY_MS,
        Number.isInteger(value) ? sessionId : "",
      ),
    duration: () => sql`(${value}, ${sessionId})`,
  }[order]();
  return beyond(
    page,
    sql`(${timeOf(page, STORED[order])}, r.session_id)`,
    bound,
  );
};

const paged = (page: RecordingPage) =>
  sql`limit ${page.limit} offset ${page.offset}`;

const tests = (page: RecordingPage) =>
  sql`${pickedFrom(
    OWNER,
    personFiltersOf(page).map(({ key }) => key),
  )} as picked, ${testedUrls(page)} as urls, ${testedIds(page)} as ids`;

const sorted = (page: RecordingPage, order: StoredOrder) => {
  const direction = directionOf(page);
  return sql`order by ${timeOf(page, STORED[order])} ${direction},
    r.session_id ${direction}`;
};

const inStoredOrder = (page: RecordingPage, order: StoredOrder) =>
  sql`where ${and(matching(page), storedCursor(page, order))}
    ${sorted(page, order)} ${paged(page)}`;

const scannedRecordings = (page: RecordingPage, order: StoredOrder) => {
  const isPieced = !isNamed(page);
  const last = sql`limit 1 offset ${page.limit - 1}`;
  const rows = isPieced
    ? sql`select r.* from session_recordings r
        where ${and(inRange(page), storedCursor(page, order))}
        ${sorted(page, order)} limit ${page.limit}`
    : sql`select r.* from session_recordings r ${OWNER_JOINS}
        ${inStoredOrder(page, order)}`;
  return sql`
    with piece as (${rows}), last as (
      select r.session_id from piece r ${sorted(page, order)} ${last}
    )
    select r.session_id as "sessionId", r.distinct_id as "distinctId",
      ${storedValue(page)[order]}
      as "orderValue", ${tests(page)},
      ${isPieced ? sql`(${matching(page)}) is true` : sql`1`} as "isListed",
      r.session_id is (select session_id from last) as "isLast"
    from piece r ${OWNER_JOINS}
    where "isListed" or "isLast"
    ${sorted(page, order)}
  `;
};

const listedRecordings = (page: RecordingPage) => {
  const { order } = page;
  const direction = directionOf(page);
  const stored = isStoredOrder(order);
  const isTested = needsTest(page);
  const values = storedValue(page);
  return sql`
    with listed as (
      select r.*,
        ${isTested ? tests(page) : sql`'[]' as picked, '[]' as urls, '[]' as ids`}
      from session_recordings r ${isTested ? OWNER_JOINS : sql``}
      ${stored ? inStoredOrder(page, order) : sql`where ${matching(page)}`}
    ), counted as (
      select r.session_id as "sessionId", r.distinct_id as "distinctId",
        r.first_timestamp as "firstTimestamp",
        r.last_timestamp as "lastTimestamp", r.created_at as "createdAt",
        r.retention_period_days as "retentionDays", r.picked, r.urls, r.ids,
        ${values.start_time} as "startUs", ${values.duration} as duration,
        ${values.recording_ttl} as "recordingTtl",
        coalesce(sum(b.active_milliseconds), 0) / 1000.0 as "activeSeconds",
        coalesce(sum(b.click_count), 0) as "clickCount",
        coalesce(sum(b.keypress_count), 0) as "keypressCount",
        coalesce(sum(b.mouse_activity_count), 0) as "mouseActivityCount",
        coalesce(sum(b.console_log_count), 0) as "consoleLogCount",
        coalesce(sum(b.console_warn_count), 0) as "consoleWarnCount",
        coalesce(sum(b.console_error_count), 0) as "consoleErrorCount"
      from listed r
      left join session_recording_blocks b
        on b.project_id = r.project_id and b.session_id = r.session_id
      group by r.session_id
    ), summed as (
      select *, max(duration - "activeSeconds", 0) as "inactiveSeconds",
        "activeSeconds" + "clickCount" + "keypressCount" + "consoleErrorCount"
          as num,
        "mouseActivityCount" + duration + "consoleErrorCount"
          + "consoleLogCount" + "consoleWarnCount" as den
      from counted
    ), hundredths as (
      select *, case when den = 0 then (num > 0) * 10000
        else min(max(num / cast(den as real) * 100, 0), 100) * 100 end as score
      from summed
    ), scored as (
      select *, (cast(score as integer) + (
        score - cast(score as integer) > 0.5
        or (score - cast(score as integer) = 0.5
          and cast(score as integer) % 2 = 1))) / 100.0 as "activityScore"
      from hundredths
    )
    select *, ${COLUMN[order]} as "orderValue" from scored
    ${
      stored || page.after === null
        ? sql``
        : sql`where ${beyond(
            page,
            sql`(${COLUMN[order]}, "sessionId")`,
            sql`(${page.after.value}, ${page.after.sessionId})`,
          )}`
    }
    order by ${COLUMN[order]} ${direction}, "sessionId" ${direction}
    ${stored ? sql`` : paged(page)}
  `;
};

const SCANNED_ROWS = 500;
const SCANNED_COMPUTED_ROWS = 5000;

type Position = Pick<RecordingPage, "after" | "from" | "to">;

const nextOf = (page: RecordingPage, last: Tested): Position => {
  const isByStart = page.order === "start_time";
  return {
    after: { value: last.orderValue, sessionId: last.sessionId },
    from: isByStart && page.direction === "ASC" ? null : page.from,
    to: isByStart && page.direction === "DESC" ? null : page.to,
  };
};

const read = ({ db, rows }: D1["Service"], page: RecordingPage) =>
  rows(Candidate, db.all(listedRecordings(page)));

const passingRows = Effect.fnUntraced(function* <
  Row extends Tested,
  Failure,
  Needs,
>(
  database: D1["Service"],
  page: RecordingPage,
  firstSize: number,
  readPart: (
    position: Position,
    size: number,
  ) => Effect.Effect<
    { readonly listed: readonly Row[]; readonly last: Tested | undefined },
    Failure,
    Needs
  >,
) {
  const wanted = page.offset + page.limit;
  const pace = yield* scanPace(firstSize);
  const testing = yield* scanSteps(database);
  const passes = passing(page);
  const found = new Map<string, Row>();
  let position: Position = page;
  let isMore = true;
  while (isMore && found.size < wanted) {
    const { listed, last } = yield* readPart(position, yield* pace);
    for (const row of listed) {
      if (found.size >= wanted) {
        break;
      }
      if (!found.has(row.sessionId) && (yield* passes(row, testing))) {
        found.set(row.sessionId, row);
      }
    }
    isMore = last !== undefined;
    if (last !== undefined) {
      position = nextOf(page, last);
    }
  }
  return [...found.values()].slice(page.offset, wanted);
});

const readTested = Effect.fnUntraced(function* (
  database: D1["Service"],
  page: RecordingPage,
) {
  yield* readablePatterns([...personFiltersOf(page), ...pageFiltersOf(page)]);
  const { order } = page;
  const partOf = ({ after, from, to }: Position, limit: number) => ({
    ...page,
    after,
    from,
    to,
    limit,
    offset: 0,
  });
  if (!isStoredOrder(order)) {
    const rows = yield* passingRows(
      database,
      page,
      SCANNED_COMPUTED_ROWS,
      (position) =>
        Effect.map(
          read(database, partOf(position, SCANNED_COMPUTED_ROWS)),
          (listed) => ({
            listed,
            last: listed.slice(SCANNED_COMPUTED_ROWS - 1).at(0),
          }),
        ),
    );
    return { rows, isWhole: true };
  }
  const passed = yield* passingRows(
    database,
    page,
    SCANNED_ROWS,
    (position, size) =>
      Effect.map(
        database.rows(
          Scanned,
          database.db.all(scannedRecordings(partOf(position, size), order)),
        ),
        (part) => ({
          listed: part.filter(({ isListed }) => isListed),
          last: part.find(({ isLast }) => isLast),
        }),
      ),
  );
  const rows =
    passed.length === 0
      ? []
      : yield* read(database, {
          ...page,
          sessionIds: passed.map(({ sessionId }) => sessionId),
          personFilters: [],
          pageFilters: [],
          anyOf: null,
          after: null,
          limit: passed.length,
          offset: 0,
        });
  return { rows, isWhole: rows.length === passed.length };
});

export const findPage = (database: D1["Service"]) => (page: RecordingPage) =>
  needsTest(page)
    ? readTested(database, page).pipe(
        Effect.repeat({ until: ({ isWhole }) => isWhole, times: 1 }),
        Effect.map(({ rows }) => rows),
      )
    : read(database, page);
