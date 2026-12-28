import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { CONFLICT, PROBED } from "./layer-d1-failures.ts";
import type { ProjectFold } from "./layer-d1-project-rows.ts";
import { rowsOf } from "./layer-d1-project-rows.ts";
import type { GuardedRead } from "./layer-d1-snapshot.ts";
import {
  advanceIdentityHeads,
  nextIdentitySeq,
  partsOf,
  perList,
} from "./layer-d1-statements.ts";
import {
  arrivalStatements,
  propertyTypeStatements,
  tallyStatements,
} from "./layer-d1-tally-writes.ts";
import type { FoldPage } from "./page.ts";

const PK_PER_MS = 1000;

export const guardStatement = ({ query, found }: GuardedRead) => sql`
  select json_extract('{}', case when (${query}) is ${found}
    then '$' else ${CONFLICT} end)`;

export const probeStatement = () => sql`select json_extract('{}', ${PROBED})`;

const finishLane = (lane: number, { cursor, next }: FoldPage) => [
  sql`update basin_lanes set state = ${JSON.stringify(next)},
      failures = 0, error = null, blocked_since = null,
      parts = ${next.child === null ? 0 : sql`parts`}
    where project_id = ${lane}`,
  sql`delete from basin_lanes where project_id = ${lane}
    and state = (select state from basin_cursor where id = ${cursor})`,
];

export const finishStatements = (page: FoldPage) => {
  const { cursor, expected, lane, next, opens = [] } = page;
  if (lane !== undefined) {
    return finishLane(lane, page);
  }
  return [
    sql`insert into basin_cursor (id, state) values (${cursor}, ${JSON.stringify(next)})
      on conflict (id) do update set state = excluded.state`,
    ...(next.child === null
      ? [sql`delete from basin_cursor where id = ${partsOf(cursor)}`]
      : []),
    ...perList(opens, (list) => [
      sql`insert into basin_lanes (project_id, state)
        select value, ${JSON.stringify(expected)} from json_each(${list})`,
    ]),
  ];
};

export const partStatement = ({ cursor, lane }: FoldPage) =>
  lane === undefined
    ? sql`insert into basin_cursor (id, state) values (${partsOf(cursor)}, '1')
        on conflict (id) do update
          set state = cast(cast(basin_cursor.state as integer) + 1 as text)`
    : sql`update basin_lanes set parts = parts + 1 where project_id = ${lane}`;

const receiptStatements = (folds: readonly ProjectFold[], slot: number) => [
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.receipts,
      (row, projectId) => [
        projectId,
        row.uuid,
        row.event,
        row.utcDay,
        row.receivedAt,
      ],
    ),
    (list) => [
      sql`insert into basin_receipts
          (project_id, uuid, event, utc_day, received_at, slot)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3,
          j.value ->> 4, ${slot} from json_each(${list}) j`,
    ],
  ),
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.hidden,
      (row, projectId) => [projectId, row.uuid, row.event, row.hideAfter],
    ),
    (list) => [
      sql`insert into basin_hidden_receipts (project_id, uuid, event, hide_after)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3
        from json_each(${list}) j where true
        on conflict (project_id, uuid, event) do update
          set hide_after = min(basin_hidden_receipts.hide_after, excluded.hide_after)`,
    ],
  ),
];

const recordingStatements = (folds: readonly ProjectFold[], now: string) => [
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.recordings.tombstones,
      (row, projectId) => [projectId, row.sessionId, row.generation],
    ),
    (list) => [
      sql`insert into replay_erasures (project_id, session_id, generation, queued_at)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, ${now}
        from json_each(${list}) j where true
        on conflict (project_id, session_id) do update set
          erased_at = null, resweep_done_at = null, queued_at = excluded.queued_at,
          generation = replay_erasures.generation + excluded.generation`,
    ],
  ),
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.recordings.dropped,
      (sessionId, projectId) => [projectId, sessionId],
    ),
    (list) =>
      ["session_recording_blocks", "session_recordings"].map(
        (table) => sql`delete from ${sql.identifier(table)}
          where (project_id, session_id) in
            (select j.value ->> 0, j.value ->> 1 from json_each(${list}) j)`,
      ),
  ),
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.recordings.recordings,
      (row, projectId) => [
        projectId,
        row.sessionId,
        row.distinctId,
        row.firstTimestamp,
        row.lastTimestamp,
        row.retentionPeriodDays,
        row.clockErrorMinutes,
        row.lastDeviceTime,
        row.firstReceivedAt,
      ],
    ),
    (list) => [
      sql`insert into session_recordings (project_id, session_id, distinct_id,
          first_timestamp, last_timestamp, retention_period_days,
          clock_error_minutes, last_device_time, first_received_at, created_at)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3,
          j.value ->> 4, j.value ->> 5, j.value ->> 6, j.value ->> 7,
          j.value ->> 8, ${now}
        from json_each(${list}) j where true
        on conflict (project_id, session_id) do update set
          first_timestamp = excluded.first_timestamp,
          last_timestamp = excluded.last_timestamp,
          retention_period_days = excluded.retention_period_days,
          clock_error_minutes = excluded.clock_error_minutes,
          last_device_time = excluded.last_device_time,
          first_received_at = excluded.first_received_at`,
    ],
  ),
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.recordings.blocks,
      (row, projectId) => [projectId, row],
    ),
    (list) => [
      sql`insert into session_recording_blocks (project_id, session_id, uuid,
          object_key, start_time, first_url, click_count, keypress_count,
          mouse_activity_count, console_log_count, console_warn_count,
          console_error_count, active_milliseconds, event_count,
          size, snapshot_source, snapshot_library, snapshot_uuids)
        select b.project_id, b.block ->> 'session_id', b.block ->> 'uuid',
          b.block ->> 'object_key', b.block ->> 'start_time',
          b.block ->> 'first_url', b.block ->> 'click_count',
          b.block ->> 'keypress_count', b.block ->> 'mouse_activity_count',
          b.block ->> 'console_log_count', b.block ->> 'console_warn_count',
          b.block ->> 'console_error_count', b.block ->> 'active_milliseconds',
          b.block ->> 'event_count',
          b.block ->> 'size', b.block ->> 'snapshot_source',
          b.block ->> 'snapshot_library', b.block -> 'snapshot_uuids'
        from (select j.value ->> 0 as project_id, j.value -> 1 as block
          from json_each(${list}) j) b where true
        on conflict do nothing`,
    ],
  ),
];

const personStatements = (folds: readonly ProjectFold[], nowMs: number) => {
  const links = rowsOf(
    folds,
    (writes) => writes.persons.links,
    (row, projectId) => [projectId, row.distinctId, row.personId, row.noted],
  ).map((row, order) => ({ row, order }));
  const moves = rowsOf(
    folds,
    (writes) => writes.persons.moves,
    (row, projectId) => [projectId, row.from, row.to],
  );
  const seq = nextIdentitySeq(sql`j.value ->> 0`);
  const relinked = folds
    .filter(
      ({ writes: { persons } }) =>
        persons.links.length + persons.moves.length > 0,
    )
    .map(({ projectId }) => projectId);
  return [
    ...perList(
      rowsOf(
        folds,
        (writes) => writes.persons.created,
        (row, projectId) => [
          projectId,
          row.id,
          row.properties,
          row.createdAt,
          row.isIdentified,
          row.lastSeenAt,
          row.rootDistinctId,
          row.rootGeneration,
        ],
      ),
      (list) => [
        sql`insert into persons (pk, project_id, id, properties, created_at,
            is_identified, last_seen_at, root_distinct_id, root_generation)
          select max(coalesce((select max(pk) from persons), 0), ${nowMs * PK_PER_MS})
              + 1 + j.key,
            j.value ->> 0, j.value ->> 1, j.value -> 2, j.value ->> 3,
            j.value ->> 4, j.value ->> 5, j.value ->> 6, j.value ->> 7
          from json_each(${list}) j`,
      ],
    ),
    ...perList(links, (list) => [
      sql`insert into person_distinct_ids (seq, project_id, distinct_id, person_id)
        select ${nowMs * PK_PER_MS} + (j.value ->> 'order'), j.value ->> '$.row[0]',
          j.value ->> '$.row[1]', j.value ->> '$.row[2]'
        from json_each(${list}) j`,
      sql`insert into basin_identity_outbox (project_id, distinct_id, seq)
        select j.value ->> 0, j.value ->> 1, ${seq}
        from (select l.value -> 'row' as value from json_each(${list}) l) j
        where j.value ->> 3 or exists (select 1 from basin_identity_outbox o
          where o.project_id = j.value ->> 0 and o.distinct_id = j.value ->> 1)
        on conflict (project_id, distinct_id) do update set seq = excluded.seq`,
    ]),
    ...perList(moves, (list) => [
      sql`insert into basin_identity_outbox (project_id, distinct_id, seq)
        select l.project_id, l.distinct_id, ${seq} from json_each(${list}) j
        cross join person_distinct_ids l on l.person_id = j.value ->> 1 where true
        on conflict (project_id, distinct_id) do update set seq = excluded.seq`,
      sql`update person_distinct_ids set person_id = (select j.value ->> 2
          from json_each(${list}) j where j.value ->> 1 = person_id)
        where person_id in (select j.value ->> 1 from json_each(${list}) j)`,
      sql`delete from persons where id in
        (select j.value ->> 1 from json_each(${list}) j)`,
    ]),
    ...(relinked.length === 0 ? [] : [advanceIdentityHeads(relinked, 0)]),
    ...perList(
      rowsOf(
        folds,
        (writes) => writes.persons.updated,
        (row, projectId) => [
          projectId,
          row.id,
          row.properties,
          row.createdAt,
          row.isIdentified,
          row.lastSeenAt,
        ],
      ),
      (list) => [
        sql`update persons set properties = u.properties, created_at = u.created_at,
            is_identified = u.is_identified, last_seen_at = u.last_seen_at
          from (select j.value ->> 1 as id, j.value -> 2 as properties,
              j.value ->> 3 as created_at, j.value ->> 4 as is_identified,
              j.value ->> 5 as last_seen_at from json_each(${list}) j) u
          where persons.id = u.id`,
      ],
    ),
  ];
};

const groupStatements = (folds: readonly ProjectFold[], now: string) => [
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.groups.types,
      (row, projectId) => [projectId, row.index, row.type, row.createdAt],
    ),
    (list) => [
      sql`insert into group_type_mappings
          (project_id, group_type_index, group_type, created_at, assigned_at)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3, ${now}
        from json_each(${list}) j`,
    ],
  ),
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.groups.groups,
      (row, projectId) => [
        projectId,
        row.index,
        row.key,
        row.properties,
        row.createdAt,
      ],
    ),
    (list) => [
      sql`insert into groups (project_id, group_type_index, group_key,
          group_properties, created_at)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value -> 3, j.value ->> 4
        from json_each(${list}) j where true
        on conflict (project_id, group_type_index, group_key) do update set
          group_properties = excluded.group_properties,
          created_at = excluded.created_at`,
    ],
  ),
];

export const foldStatements = (
  folds: readonly ProjectFold[],
  slot: number,
  nowMs: number,
): SQL[] => {
  const now = new Date(nowMs).toISOString();
  return [
    ...receiptStatements(folds, slot),
    ...recordingStatements(folds, now),
    ...personStatements(folds, nowMs),
    ...groupStatements(folds, now),
    ...tallyStatements(folds),
    ...arrivalStatements(folds),
    ...propertyTypeStatements(folds),
  ];
};
