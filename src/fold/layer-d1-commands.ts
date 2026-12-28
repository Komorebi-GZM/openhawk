import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Clock, Effect, Schema } from "effect";

import { unindexed } from "../db/d1.ts";
import { personKey } from "../persons/layer-d1-identities.ts";
import { CURSOR_ID } from "../server/storage/basin-cursor.ts";
import { BLOCKS_PER_DELETE } from "./fold.ts";
import type { CommandHandlers, FoldCommand, FoldFailed } from "./fold.ts";
import type { FoldConflict, FoldProbed } from "./layer-d1-failures.ts";
import { failureOf } from "./layer-d1-failures.ts";
import type { Batch } from "./layer-d1-statements.ts";
import {
  advanceIdentityHeads,
  nextIdentitySeq,
  partsOf,
} from "./layer-d1-statements.ts";

type Failure = FoldConflict | FoldFailed | FoldProbed;

const RECEIPTS_PER_CHUNK = 10_000;

const decodeQueued = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      projectId: Schema.Finite,
      sessionId: Schema.String,
      generation: Schema.Finite,
    }),
  ),
);
const decodeCount = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.Struct({ count: Schema.Finite })]),
);

const run = (batch: Batch, statements: readonly SQL[]) =>
  Effect.map(
    batch(statements).pipe(Effect.mapError(failureOf)),
    (results): readonly (readonly unknown[])[] => results,
  );

const nowIso = Effect.map(Clock.currentTimeMillis, (millis) =>
  new Date(millis).toISOString(),
);

const active = (projectId: number) => sql`
  exists (select 1 from projects
    where id = ${projectId} and deleting_at is null)`;

const named = (projectId: number) =>
  sql`${unindexed(sql`project_id`)} = ${projectId}`;

const targetedPersons = ({ projectId, target }: FoldCommand<"DeletePersons">) =>
  "personIds" in target
    ? sql`select id from persons where ${named(projectId)}
        and id in (select value from json_each(${JSON.stringify(target.personIds.map((id) => id.toLowerCase()))}))
        and ${active(projectId)}`
    : sql`select l.person_id as id
        from json_each(${JSON.stringify(target.distinctIds)}) j
        cross join person_distinct_ids l
          on l.project_id = ${projectId} and l.distinct_id = j.value
        where ${active(projectId)}`;

const doomedLinks = (command: FoldCommand<"DeletePersons">) => {
  const { projectId, target, flags } = command;
  const persons =
    "personIds" in target
      ? sql`select value from json_each(${JSON.stringify(target.personIds.map((id) => id.toLowerCase()))})`
      : targetedPersons(command);
  return sql`${named(projectId)} and ${flags.keepPerson ? 0 : 1}
    and ${active(projectId)} and person_id in (${persons})`;
};

const targetedAliases = (command: FoldCommand<"DeletePersons">) => {
  const { projectId, target } = command;
  const requested = "distinctIds" in target ? target.distinctIds : [];
  return sql`
    select distinct_id from person_distinct_ids where ${named(projectId)}
      and person_id in (${targetedPersons(command)})
    union select value from json_each(${JSON.stringify(requested)})
      where ${active(projectId)}`;
};

const fenceStatement = (command: FoldCommand<"DeletePersons">, now: string) => {
  const { projectId, flags } = command;
  return sql`
    insert into basin_erasure (project_id, distinct_id, cutoff_received_at,
      profiles_through, recordings_through, profile_generation,
      retired_through, retired_keys, event_cutoffs)
    select ${projectId}, a.distinct_id,
      ${flags.deleteEvents ? now : null}, ${flags.keepPerson ? null : now},
      ${flags.deleteRecordings ? now : null}, ${flags.keepPerson ? 0 : 1},
      ${flags.keepPerson ? "[]" : JSON.stringify([now])},
      ${flags.keepPerson ? sql`'[]'` : sql`json_array(${personKey})`},
      ${flags.deleteEvents ? JSON.stringify([now]) : "[]"}
    from (${targetedAliases(command)}) a
    left join person_distinct_ids l
      on l.project_id = ${projectId} and l.distinct_id = a.distinct_id
    left join persons p on p.id = l.person_id and p.project_id = ${projectId}
    where true
    on conflict (project_id, distinct_id) do update set
      cutoff_received_at = max(coalesce(basin_erasure.cutoff_received_at, excluded.cutoff_received_at),
        coalesce(excluded.cutoff_received_at, basin_erasure.cutoff_received_at)),
      profiles_through = max(coalesce(basin_erasure.profiles_through, excluded.profiles_through),
        coalesce(excluded.profiles_through, basin_erasure.profiles_through)),
      recordings_through = max(coalesce(basin_erasure.recordings_through, excluded.recordings_through),
        coalesce(excluded.recordings_through, basin_erasure.recordings_through)),
      profile_generation = basin_erasure.profile_generation + excluded.profile_generation
      ${
        flags.keepPerson
          ? sql``
          : sql`, retired_through = json_insert(basin_erasure.retired_through,
              '$[#]', excluded.retired_through ->> 0),
            retired_keys = json_insert(basin_erasure.retired_keys,
              '$[#]', excluded.retired_keys ->> 0)`
      }
      ${
        flags.deleteEvents
          ? sql`, event_cutoffs = json_insert(basin_erasure.event_cutoffs,
              '$[#]', excluded.event_cutoffs ->> 0)`
          : sql``
      }`;
};

const deletePersons = (batch: Batch, command: FoldCommand<"DeletePersons">) =>
  Effect.gen(function* () {
    const { projectId, flags } = command;
    const now = yield* nowIso;
    const aliases = targetedAliases(command);
    const persons = targetedPersons(command);
    const recordings = sql`project_id = ${projectId}
      and ${flags.deleteRecordings ? 1 : 0} and distinct_id in (${aliases})`;
    const [found, queued = []] = yield* run(batch, [
      sql`select count(distinct id) as count from (${persons})`,
      sql`insert into replay_erasures (project_id, session_id, queued_at)
        select project_id, session_id, ${now} from session_recordings
        where ${recordings}
        on conflict (project_id, session_id) do update set
          erased_at = null, resweep_done_at = null, queued_at = excluded.queued_at,
          generation = replay_erasures.generation + 1
        returning project_id as "projectId", session_id as "sessionId", generation`,
      sql`delete from session_recording_blocks where project_id = ${projectId}
        and session_id in (select session_id from session_recordings where ${recordings})`,
      sql`delete from session_recordings where ${recordings}`,
      sql`insert into basin_identity_outbox (project_id, distinct_id, seq)
        select ${projectId}, a.distinct_id, ${nextIdentitySeq(sql`${projectId}`)}
        from (${aliases}) a
        where ${flags.deleteEvents || !flags.keepPerson ? 1 : 0}
          or not exists (select 1 from basin_erasure e
            where e.project_id = ${projectId} and e.distinct_id = a.distinct_id)
        on conflict (project_id, distinct_id) do update set seq = excluded.seq`,
      advanceIdentityHeads([projectId], flags.deleteEvents ? 1 : 0),
      fenceStatement(command, now),
      sql`insert into event_deletions (project_id, person_id, created_at)
        select ${projectId}, id, ${now} from (${persons})
        where ${flags.deleteEvents ? 1 : 0}
        on conflict (project_id, person_id) do update set
          created_at = excluded.created_at, delete_verified_at = null`,
      sql`update error_issues set
          name = iif(name_edited, name, null),
          description = iif(description_edited, description, null)
        where project_id = ${projectId} and ${flags.deleteEvents ? 1 : 0}
          and ((not name_edited and name is not null)
            or (not description_edited and description is not null))
          and exists (${aliases})`,
      sql`pragma defer_foreign_keys = on`,
      sql`delete from persons where ${named(projectId)}
        and ${flags.keepPerson ? 0 : 1} and id in (${persons})`,
      sql`delete from person_distinct_ids where ${doomedLinks(command)}`,
    ]);
    return {
      found: decodeCount(found)[0].count,
      sessions: decodeQueued(queued),
    };
  });

const listed = ({
  projectId,
  sessionIds,
}: FoldCommand<"DeleteRecordings" | "ExpireRecordings">) => sql`
  select j.value from json_each(${JSON.stringify([...new Set(sessionIds)])}) j
  where ${active(projectId)}`;

const removeRecordings = (command: FoldCommand<"DeleteRecordings">) =>
  ["session_recording_blocks", "session_recordings"].map(
    (table) => sql`
      delete from ${sql.identifier(table)} where project_id = ${command.projectId}
        and session_id in (${listed(command)})`,
  );

const deleteRecordings = (
  batch: Batch,
  command: FoldCommand<"DeleteRecordings">,
) =>
  Effect.gen(function* () {
    const now = yield* nowIso;
    const [queued = []] = yield* run(batch, [
      sql`insert into replay_erasures (project_id, session_id, queued_at)
        select ${command.projectId}, s.value, ${now}
        from (${listed(command)}) s where true
        on conflict do nothing
        returning project_id as "projectId", session_id as "sessionId", generation`,
      ...removeRecordings(command),
    ]);
    return decodeQueued(queued);
  });

const expireRecordings = (
  batch: Batch,
  command: FoldCommand<"ExpireRecordings">,
) =>
  Effect.gen(function* () {
    const expired = sql`project_id = ${command.projectId}
      and session_id in (${listed(command)}) and expires_at < ${command.now}`;
    yield* run(batch, [
      sql`delete from session_recording_blocks where rowid in (
          select b.rowid from session_recordings r
          cross join session_recording_blocks b
            on b.project_id = r.project_id and b.session_id = r.session_id
          where r.project_id = ${command.projectId}
            and r.session_id in (${listed(command)})
            and r.expires_at < ${command.now}
          limit ${BLOCKS_PER_DELETE})
        returning 1`,
    ]).pipe(
      Effect.repeat({
        while: ([deleted = []]) => deleted.length === BLOCKS_PER_DELETE,
      }),
    );
    const now = yield* nowIso;
    const [queued = []] = yield* run(batch, [
      sql`insert into replay_erasures (project_id, session_id, queued_at)
        select project_id, session_id, ${now}
        from session_recordings where ${expired}
        on conflict (project_id, session_id) do update set
          erased_at = null, resweep_done_at = null, queued_at = excluded.queued_at,
          generation = replay_erasures.generation + 1
        returning project_id as "projectId", session_id as "sessionId", generation`,
      sql`delete from session_recording_blocks
        where project_id = ${command.projectId} and session_id in
          (select session_id from session_recordings where ${expired})`,
      sql`delete from session_recordings where ${expired}`,
    ]);
    return decodeQueued(queued);
  });

const reassignGroup = (batch: Batch, command: FoldCommand<"ReassignGroup">) =>
  Effect.gen(function* () {
    const { projectId, index, from, to } = command;
    const now = yield* nowIso;
    const assignable = sql`${active(projectId)}
      and exists (select 1 from group_type_mappings where project_id = ${projectId}
        and group_type_index = ${index} and group_type = ${from})
      and not exists (select 1 from group_type_mappings
        where project_id = ${projectId} and group_type = ${to})`;
    const [open = [], , , updated = []] = yield* run(batch, [
      sql`select 1 from projects where id = ${projectId} and deleting_at is null`,
      sql`insert into group_type_reassignments
          (project_id, group_type_index, from_type, to_type, reassigned_at)
        select ${projectId}, ${index}, ${from}, ${to}, ${now} where ${assignable}`,
      sql`delete from groups where project_id = ${projectId}
        and group_type_index = ${index} and ${assignable}`,
      sql`update group_type_mappings set group_type = ${to}, assigned_at = ${now},
          created_at = ${now}
        where project_id = ${projectId} and group_type_index = ${index}
          and ${assignable} returning group_type_index`,
    ]);
    if (open.length === 0) {
      return "ProjectUnavailable" as const;
    }
    return updated.length === 0
      ? ("NotCurrent" as const)
      : ("Reassigned" as const);
  });

const advanceRetention = (
  batch: Batch,
  { projectId, now }: FoldCommand<"AdvanceRetention">,
) =>
  Effect.asVoid(
    run(batch, [
      sql`insert into basin_retention (project_id, expired_before)
        select id, strftime('%Y-%m-%dT%H:%M:%fZ', ${now},
          '-' || event_retention_days || ' days')
        from projects where id = ${projectId} and deleting_at is null
        on conflict (project_id) do update set expired_before =
          max(coalesce(basin_retention.expired_before, excluded.expired_before),
            excluded.expired_before)`,
    ]),
  );

const fenceDeletedProject = (
  batch: Batch,
  { projectId }: FoldCommand<"FenceDeletedProject">,
) =>
  Effect.map(
    run(batch, [
      sql`insert into basin_retention (project_id, deleted_at)
        select id, deleting_at from projects
        where id = ${projectId} and deleting_at is not null
        on conflict (project_id) do update set deleted_at =
          min(coalesce(basin_retention.deleted_at, excluded.deleted_at),
            excluded.deleted_at)
        returning project_id`,
    ]),
    ([fenced = []]) => fenced.length > 0,
  );

const ROTATE_AFTER_MS = 168 * 60 * 60 * 1000;
const BEHIND_ROTATE_AFTER_MS = 2 * ROTATE_AFTER_MS;
const before = (millis: number, age: number) =>
  new Date(millis - age).toISOString();

const rotationDue = (millis: number, behind: boolean) => sql`
  exists (select 1 from basin_receipt_window
    where id = 1 and rotated_at <= ${before(millis, behind ? BEHIND_ROTATE_AFTER_MS : ROTATE_AFTER_MS)}
      and (rotated_at <= ${before(millis, BEHIND_ROTATE_AFTER_MS)}
        or not exists (select 1 from basin_lanes where parts > 0)))
  and not exists (select 1 from basin_cursor where id = ${partsOf(CURSOR_ID)})`;

const oldSlot = () =>
  sql`(select 1 - current_slot from basin_receipt_window where id = 1)`;

export const rotateReceiptsStep = (batch: Batch, behind: boolean) =>
  Effect.gen(function* () {
    const millis = yield* Clock.currentTimeMillis;
    const now = new Date(millis).toISOString();
    const due = rotationDue(millis, behind);
    const [, deleted = [], flipped = []] = yield* run(batch, [
      sql`insert into basin_receipt_window (id, current_slot, rotated_at)
        values (1, 0, ${now}) on conflict (id) do nothing`,
      sql`delete from basin_receipts where rowid in (
          select rowid from basin_receipts order by rowid limit ${RECEIPTS_PER_CHUNK})
        and slot = ${oldSlot()} and ${due}
        returning 1`,
      sql`update basin_receipt_window
        set current_slot = 1 - current_slot, rotated_at = ${now}
        where id = 1 and ${due}
          and coalesce((select slot from basin_receipts order by rowid limit 1)
            <> 1 - current_slot, true)
        returning 1`,
    ]);
    if (flipped.length > 0) {
      return "rotated" as const;
    }
    return deleted.length > 0 ? ("draining" as const) : ("idle" as const);
  });

export const d1Commands = (
  batch: Batch,
): Omit<CommandHandlers<Failure>, "RotateReceipts"> => ({
  DeletePersons: (command) => deletePersons(batch, command),
  DeleteRecordings: (command) => deleteRecordings(batch, command),
  ExpireRecordings: (command) => expireRecordings(batch, command),
  ReassignGroup: (command) => reassignGroup(batch, command),
  AdvanceRetention: (command) => advanceRetention(batch, command),
  FenceDeletedProject: (command) => fenceDeletedProject(batch, command),
});
