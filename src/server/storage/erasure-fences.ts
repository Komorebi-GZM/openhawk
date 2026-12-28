import type { Sql } from "../../db/pg.ts";
import { aliasKeys } from "./person-identity.ts";

export const lockActiveProject = (sql: Sql, projectId: number) => sql`
  select id from projects where id = ${projectId} and deleting_at is null for update
`;

interface EraseScope {
  readonly deleteEvents: boolean;
  readonly deleteRecordings: boolean;
  readonly keepPerson: boolean;
}

export const fenceAliases = (
  sql: Sql,
  projectId: number,
  aliases: readonly string[],
  flags: EraseScope,
  at: string,
) => sql`
  with keyed as (${aliasKeys(sql, projectId)})
  insert into basin_erasure (project_id, distinct_id, cutoff_received_at, profiles_through, recordings_through, profile_generation, retired_through, retired_keys, event_cutoffs)
  select ${projectId}, ids.alias,
    case when ${flags.deleteEvents} then ${at}::timestamptz end,
    case when ${!flags.keepPerson} then ${at}::timestamptz end,
    case when ${flags.deleteRecordings} then ${at}::timestamptz end,
    case when ${!flags.keepPerson} then 1 else 0 end,
    case when ${!flags.keepPerson} then array[${at}::timestamptz] else '{}'::timestamptz[] end,
    case when ${!flags.keepPerson} then array[keyed.key] else '{}'::text[] end,
    case when ${flags.deleteEvents} then array[${at}::timestamptz] else '{}'::timestamptz[] end
  from jsonb_array_elements_text(${JSON.stringify(aliases)}::jsonb) as ids(alias)
  left join keyed on keyed.distinct_id = ids.alias
  on conflict (project_id, distinct_id) do update set
    cutoff_received_at = greatest(basin_erasure.cutoff_received_at, excluded.cutoff_received_at),
    profiles_through = greatest(basin_erasure.profiles_through, excluded.profiles_through),
    recordings_through = greatest(basin_erasure.recordings_through, excluded.recordings_through),
    profile_generation = basin_erasure.profile_generation + excluded.profile_generation,
    retired_through = basin_erasure.retired_through || excluded.retired_through,
    retired_keys = basin_erasure.retired_keys || excluded.retired_keys,
    event_cutoffs = basin_erasure.event_cutoffs || excluded.event_cutoffs
`;

export const clearGeneratedLabels = (sql: Sql, projectId: number) => sql`
  update error_issues set
    name = case when name_edited then name end,
    description = case when description_edited then description end
  where project_id = ${projectId} and
    ((not name_edited and name is not null) or
     (not description_edited and description is not null))
`;

export const advanceRetention = (
  sql: Sql,
  projectId: number,
  now: string,
) => sql`
  insert into basin_retention(project_id, expired_before)
  select id, ${now}::timestamptz - event_retention_days * interval '24 hours'
  from projects where id = ${projectId} and deleting_at is null for update
  on conflict (project_id) do update set
    expired_before = greatest(basin_retention.expired_before, excluded.expired_before)
`;

export const fenceDeletedProject = (sql: Sql, projectId: number) => sql`
  insert into basin_retention(project_id, deleted_at)
  select id, deleting_at from projects where id = ${projectId} and deleting_at is not null for update
  on conflict (project_id) do update set
    deleted_at = least(basin_retention.deleted_at, excluded.deleted_at)
  returning project_id
`;
