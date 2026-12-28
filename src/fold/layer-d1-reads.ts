import { sql } from "drizzle-orm";

import { GROUP_SLOTS } from "./compute/groups.ts";
import { MOST_MOVED_IDS } from "./compute/persons.ts";
import { jsonLists, partsOf } from "./layer-d1-statements.ts";
import type { FoldEvent, FoldPage, ProjectRows } from "./page.ts";

const GUARD_ROWS = 500;
const PROPERTY_TEXT_BUDGET = 12_000_000;

interface PageKeys {
  readonly projects: readonly number[];
  readonly aliases: readonly unknown[];
  readonly profiles: readonly unknown[];
  readonly merged: readonly unknown[];
  readonly sessions: readonly unknown[];
  readonly groups: readonly unknown[];
  readonly receipts: readonly unknown[];
  readonly snapshots: readonly unknown[];
}

const linked = (events: readonly FoldEvent[]) =>
  events.flatMap((event) =>
    event.merge_source === undefined
      ? [event.distinct_id]
      : [event.distinct_id, event.merge_source],
  );

const projectKeys = ({
  id,
  captured,
  blocks,
  cleanup,
}: ProjectRows): PageKeys => {
  const decoded = blocks.filter((block) => block.decoded);
  const keyed = (values: readonly string[]) =>
    Array.from(new Set(values), (value) => [id, value]);
  return {
    projects: [id],
    aliases: keyed([
      ...linked(captured),
      ...blocks.map((block) => block.distinct_id),
    ]),
    profiles: keyed(
      linked(captured.filter((event) => event.makes_person === true)),
    ),
    merged: keyed(
      linked(captured.filter((event) => event.merge_source !== undefined)),
    ),
    sessions: keyed([...decoded.map((block) => block.session_id), ...cleanup]),
    groups: keyed(
      captured.flatMap((event) =>
        event.group_key === undefined ? [] : [event.group_key],
      ),
    ),
    receipts: captured.map((event) => [id, event.uuid, event.event]),
    snapshots: decoded.flatMap(({ session_id, snapshots }) =>
      snapshots.map(({ uuid, device_time }) => [
        id,
        session_id,
        uuid,
        device_time,
      ]),
    ),
  };
};

export const pageKeys = (projects: readonly ProjectRows[]): PageKeys => {
  const keys = projects.map((project) => projectKeys(project));
  return {
    projects: keys.flatMap((of) => of.projects),
    aliases: keys.flatMap((of) => of.aliases),
    profiles: keys.flatMap((of) => of.profiles),
    merged: keys.flatMap((of) => of.merged),
    sessions: keys.flatMap((of) => of.sessions),
    groups: keys.flatMap((of) => of.groups),
    receipts: keys.flatMap((of) => of.receipts),
    snapshots: keys.flatMap((of) => of.snapshots),
  };
};

const positionQuery = ({ cursor, lane }: Pick<FoldPage, "cursor" | "lane">) =>
  lane === undefined
    ? sql`select json_array((select state from basin_cursor where id = ${cursor}),
        (select state from basin_cursor where id = ${partsOf(cursor)}),
        json((select json_group_array(project_id) from
          (select project_id from basin_lanes order by project_id)))) as found`
    : sql`select json_array((select state from basin_lanes where project_id = ${lane}),
        (select cast(parts as text) from basin_lanes where project_id = ${lane}),
        json_array()) as found`;

export const guardedQueries = (
  page: Pick<FoldPage, "cursor" | "lane">,
  keys: PageKeys,
) => ({
  cursor: [positionQuery(page)],
  window: [
    sql`select json_array(coalesce((select current_slot from basin_receipt_window where id = 1), 0)) as found`,
  ],
  projects: jsonLists(keys.projects).map(
    (list) => sql`
      select json_group_array(json_array(j.value, p.id is not null,
        p.deleting_at, p.replay_retention_days, p.event_retention_days,
        r.expired_before, r.deleted_at)) as found
      from json_each(${list}) j
      left join projects p on p.id = j.value
      left join basin_retention r on r.project_id = j.value`,
  ),
  aliases: jsonLists(keys.aliases, GUARD_ROWS).map(
    (list) => sql`
      select json_group_array(json_array(j.value ->> 0, j.value ->> 1,
        l.person_id, e.distinct_id is not null, e.cutoff_received_at,
        e.profiles_through, e.recordings_through, e.profile_generation)) as found
      from json_each(${list}) j
      left join person_distinct_ids l
        on l.project_id = j.value ->> 0 and l.distinct_id = j.value ->> 1
      left join basin_erasure e
        on e.project_id = j.value ->> 0 and e.distinct_id = j.value ->> 1`,
  ),
  sessions: jsonLists(keys.sessions, GUARD_ROWS).map(
    (list) => sql`
      select json_group_array(json_array(j.value ->> 0, j.value ->> 1,
        s.distinct_id, s.first_timestamp, s.last_timestamp,
        s.retention_period_days, s.clock_error_minutes, s.last_device_time, s.first_received_at, d.generation)) as found
      from json_each(${list}) j
      left join session_recordings s
        on s.project_id = j.value ->> 0 and s.session_id = j.value ->> 1
      left join replay_erasures d
        on d.project_id = j.value ->> 0 and d.session_id = j.value ->> 1`,
  ),
  mappings: jsonLists(keys.projects).map(
    (list) => sql`
      select json_group_array(json_array(m.project_id, m.group_type_index,
        m.group_type, m.assigned_at)) as found
      from json_each(${list}) j
      cross join group_type_mappings m on m.project_id = j.value`,
  ),
});

const withinBudget = (rows: readonly unknown[], budgeted: boolean) => {
  const lists = jsonLists(rows);
  const budget = budgeted
    ? Math.floor(PROPERTY_TEXT_BUDGET / lists.length)
    : Number.MAX_SAFE_INTEGER;
  return lists.map((list) => ({ list, budget }));
};

export const openQueries = (keys: PageKeys, budgeted: boolean) => ({
  receipts: jsonLists(keys.receipts).map(
    (list) => sql`
      select json_array(r.project_id, r.uuid, r.event, r.utc_day, r.received_at) as found
      from json_each(${list}) j
      cross join basin_receipts r on r.project_id = j.value ->> 0
        and r.uuid = j.value ->> 1 and r.event = j.value ->> 2`,
  ),
  hidden: jsonLists(keys.receipts).map(
    (list) => sql`
      select json_array(h.project_id, h.uuid, h.event, h.hide_after) as found
      from json_each(${list}) j
      cross join basin_hidden_receipts h on h.project_id = j.value ->> 0
        and h.uuid = j.value ->> 1 and h.event = j.value ->> 2`,
  ),
  persons: withinBudget(keys.profiles, budgeted).map(
    ({ list, budget }) => sql`
      select json_array(p.project_id, p.id,
        case when sized.total <= ${budget} then json(p.properties) end,
        p.created_at, p.is_identified, p.last_seen_at, p.root_distinct_id,
        p.root_generation) as found
      from (select id, sum(octet_length(properties))
            over (order by id rows unbounded preceding) as total
          from persons where id in (select l.person_id from json_each(${list}) j
            cross join person_distinct_ids l
              on l.project_id = j.value ->> 0 and l.distinct_id = j.value ->> 1)
        ) sized
      cross join persons p on p.id = sized.id`,
  ),
  idCounts: jsonLists(keys.merged).map(
    (list) => sql`
      select json_array(p.project_id, p.id, (select count(*) from (
          select 1 from person_distinct_ids d where d.person_id = p.id
          limit ${MOST_MOVED_IDS + 1}))) as found
      from persons p where p.id in (select l.person_id from json_each(${list}) j
        cross join person_distinct_ids l
          on l.project_id = j.value ->> 0 and l.distinct_id = j.value ->> 1)`,
  ),
  groups: withinBudget(keys.groups, budgeted).map(
    ({ list, budget }) => sql`
      select json_array(g.project_id, g.group_type_index, g.group_key,
        case when sized.total <= ${budget} then json(g.group_properties) end,
        g.created_at) as found
      from (select g.rowid as at, sum(octet_length(g.group_properties))
            over (order by g.rowid rows unbounded preceding) as total
          from json_each(${list}) j
          cross join json_each(${JSON.stringify(GROUP_SLOTS)}) slot
          cross join groups g on g.project_id = j.value ->> 0
            and g.group_type_index = slot.value and g.group_key = j.value ->> 1
        ) sized
      cross join groups g on g.rowid = sized.at`,
  ),
  counted: jsonLists(keys.snapshots).map(
    (list) => sql`
      with sent as materialized (
        select j.value ->> 0 as project_id, j.value ->> 1 as session_id,
          j.value ->> 2 as uuid, j.value ->> 3 as device_time
        from json_each(${list}) j
      )
      select json_array(b.project_id, b.session_id, u.value) as found
      from (
        select project_id, session_id, min(device_time) as device_time
        from sent group by project_id, session_id
      ) s
      cross join session_recordings r on r.project_id = s.project_id
        and r.session_id = s.session_id
        and (r.last_device_time is null or s.device_time <= r.last_device_time)
      cross join session_recording_blocks b on b.project_id = s.project_id
        and b.session_id = s.session_id
      cross join json_each(b.snapshot_uuids) u
      where (b.project_id, b.session_id, u.value) in (
        select project_id, session_id, uuid from sent)`,
  ),
});
