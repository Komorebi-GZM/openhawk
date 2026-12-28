import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Array, Clock, Effect, Layer, Schema } from "effect";

import { D1, fromNow, micros, readRows, valuesOf } from "../db/d1.ts";
import { now } from "../db/tables/sqlite/time.ts";
import {
  Covered,
  DeletedProject,
  encodeState,
  ErasedPerson,
  ErasureFile,
  ErasureRun,
  EventDeletion,
  EventErasure,
  FileStates,
  REOPENED_AT_ONCE,
  rowsOf,
  RUN_ID,
} from "./event-erasure.ts";
import type {
  ArrivedEvent,
  DeletionFilter,
  ErasureRun as Run,
} from "./event-erasure.ts";

const Count = Schema.Struct({ count: Schema.Int });

const covers = sql`(select covers_through from event_erasure_run
  where id = ${RUN_ID})`;

const deletedBy = (through: SQL) => sql`iif(cutoff_received_at <= ${through},
  cutoff_received_at, (select max(value) from json_each(event_cutoffs)
    where value <= ${through}))`;

const slicesOf = (token: string) => sql`json_extract(state, '$._tag') = 'Slice'
  and json_extract(state, '$.token') = ${token}`;

const abandoned = Effect.map(Clock.currentTimeMillis, (since) =>
  encodeState(FileStates.Abandoned({ since })),
);

const tag = sql`json_extract(state, '$._tag')`;

const isAbandoned = sql`json_extract(state, '$._tag') = 'Abandoned'`;

const current = (run: Run) => sql`id = ${RUN_ID} and started_at = ${run.id}`;

const checked = (run: Run) => sql`${current(run)} and source_token is null
  and clean_sequence is ${run.cleanSequence}`;

const running = (run: Run) => sql`exists (select 1 from event_erasure_run
  where ${current(run)} and finished_at is null)`;

const put = (run: Run, files: readonly ErasureFile[]) =>
  sql`insert into event_erasure_files (path, state)
    select value ->> 'path', value ->> 'state' from json_each(${rowsOf(files)})
    where ${running(run)}
    on conflict (path) do update set state = excluded.state`;

const holds = (token: string) => sql`exists (select 1 from event_erasure_run
  where id = ${RUN_ID} and source_token = ${token})`;

const arrived = (events: readonly ArrivedEvent[]) => sql`(
  select value ->> 'projectId' as project_id,
    value ->> 'distinctId' as distinct_id,
    value ->> 'receivedAt' as received_at
  from json_each(${JSON.stringify(events)}))`;

const reopenDeletionsOf = (events: readonly ArrivedEvent[]) =>
  sql`update event_deletions set delete_verified_at = null
    where delete_verified_at is not null and (project_id, created_at) in (
      select e.project_id, cutoff.value
      from ${arrived(events)} a join basin_erasure e using (project_id, distinct_id),
        json_each(e.event_cutoffs) as cutoff
      where cutoff.value >= a.received_at)`;

const nothingTaken = sql`source_path = null, source_token = null`;

const matching = ({ projectId, status, personId }: DeletionFilter) => sql`
  project_id = ${projectId}
  ${status === "pending" ? sql`and delete_verified_at is null` : sql``}
  ${status === "completed" ? sql`and delete_verified_at is not null` : sql``}
  ${personId === undefined ? sql`` : sql`and person_id = ${personId}`}`;

export const EventErasureD1 = Layer.effect(
  EventErasure,
  Effect.map(D1, ({ batch }) => {
    const send = (...statements: readonly SQL[]) =>
      Effect.asVoid(batch(statements));
    return EventErasure.of({
      run: ({ everyMs, settleMs }) =>
        Effect.map(
          Effect.andThen(
            send(sql`insert into event_erasure_run (id, started_at, covers_through)
              select ${RUN_ID}, ${now}, ${fromNow(-settleMs)}
              where not exists (select 1 from event_erasure_run
                  where finished_at is null or started_at > ${fromNow(-everyMs)})
                and (exists (select 1 from basin_erasure
                    where ${deletedBy(fromNow(-settleMs))} is not null)
                  or exists (select 1 from basin_retention
                    where deleted_at <= ${fromNow(-settleMs)}))
              on conflict (id) do update set started_at = excluded.started_at,
                covers_through = excluded.covers_through, finished_at = null,
                clean_sequence = null, ${nothingTaken}`),
            readRows(
              batch,
              ErasureRun,
              sql`select started_at as id,
                  source_path as "sourcePath",
                  source_token as "sourceToken",
                  clean_sequence as "cleanSequence"
                from event_erasure_run
                where id = ${RUN_ID} and finished_at is null`,
            ),
          ),
          Array.head,
        ),
      covered: Effect.map(
        readRows(
          batch,
          Covered,
          sql`select covers_through as through
            from event_erasure_run where id = ${RUN_ID}`,
        ),
        Array.head,
      ),
      reopen: (events) =>
        send(
          reopenDeletionsOf(events),
          sql`update event_erasure_run
            set clean_sequence = null
            where id = ${RUN_ID} and exists (select 1
              from ${arrived(events)} a join basin_erasure e using (project_id, distinct_id)
              where ${deletedBy(covers)} >= a.received_at)`,
        ),
      erased: Effect.all({
        people: readRows(
          batch,
          ErasedPerson,
          sql`select project_id as "projectId", distinct_id as "distinctId",
              ${micros(deletedBy(covers))} as through
            from basin_erasure where ${deletedBy(covers)} is not null`,
        ),
        projects: Effect.map(
          readRows(
            batch,
            DeletedProject,
            sql`select project_id as id from basin_retention
              where deleted_at <= ${covers}`,
          ),
          (rows) => rows.map(({ id }) => id),
        ),
      }),
      files: readRows(
        batch,
        ErasureFile,
        sql`select path, state from event_erasure_files
          where ${tag} in ('Abandoned', 'Slice')`,
      ),
      unread: (limit) =>
        readRows(
          batch,
          ErasureFile,
          sql`select path, state from event_erasure_files
            where ${tag} = 'Unread' order by path limit ${limit}`,
        ),
      found: readRows(
        batch,
        ErasureFile,
        sql`select path, state from event_erasure_files
          where ${tag} = 'Read' and json_array_length(state, '$.projects') > 0`,
      ),
      list: (run, files) =>
        send(sql`${put(run, files)}
          where (json_extract(event_erasure_files.state, '$.size'),
              json_extract(event_erasure_files.state, '$.uploaded'))
            is not (json_extract(excluded.state, '$.size'),
              json_extract(excluded.state, '$.uploaded'))`),
      markRead: (run, files, events) =>
        send(
          put(run, files),
          ...Array.chunksOf(events, REOPENED_AT_ONCE).map(
            (some) => sql`${reopenDeletionsOf(some)} and ${running(run)}`,
          ),
        ),
      begin: (path, slice) =>
        send(sql`insert into event_erasure_files (path, state)
          select ${path}, ${encodeState(slice)} where ${holds(slice.token)}`),
      complete: (path, slice) =>
        send(sql`update event_erasure_files set state = ${encodeState(slice)}
          where path = ${path} and ${slicesOf(slice.token)}
            and ${holds(slice.token)}`),
      abandon: (paths) =>
        Effect.flatMap(abandoned, (state) =>
          send(sql`insert into event_erasure_files (path, state)
            select value, ${state} from ${valuesOf(paths)} where true
            on conflict (path) do update set state = excluded.state`),
        ),
      forget: (path) =>
        send(sql`delete from event_erasure_files where path = ${path}`),
      take: (run, path, token) =>
        send(sql`update event_erasure_run
          set source_path = ${path}, source_token = ${token}
          where ${current(run)} and source_token is null`),
      release: (token) =>
        Effect.flatMap(abandoned, (state) =>
          send(
            sql`update event_erasure_files set state = ${state}
              where ${slicesOf(token)}`,
            sql`update event_erasure_run set ${nothingTaken}
              where id = ${RUN_ID} and source_token = ${token}`,
          ),
        ),
      swapped: (token) =>
        send(
          sql`delete from event_erasure_files where ${slicesOf(token)}`,
          sql`update event_erasure_files
            set state = json_set(state, '$.rewritten', json('true'))
            where ${tag} = 'Read' and path = (select source_path
              from event_erasure_run
              where id = ${RUN_ID} and source_token = ${token})`,
          sql`update event_erasure_run set ${nothingTaken},
            clean_sequence = null
            where id = ${RUN_ID} and source_token = ${token}`,
        ),
      settle: (run, sequence) =>
        send(sql`update event_erasure_run
          set clean_sequence = ${sequence}
          where ${checked(run)}`),
      finish: (run, blocked) =>
        send(
          sql`update event_deletions set delete_verified_at =
              case when delete_verified_at is null then ${now} end
            where (delete_verified_at is not null)
                = (project_id in ${valuesOf(blocked)})
              and (delete_verified_at is not null
                or project_id not in (select project_id from basin_lanes))
              and exists (select 1 from event_erasure_run
                where ${checked(run)} and finished_at is null)
              and created_at <= ${covers}`,
          sql`delete from event_erasure_files
            where not (${isAbandoned}) and exists (select 1 from event_erasure_run
              where ${checked(run)})`,
          sql`update event_erasure_run set finished_at = ${now}
            where ${checked(run)} and finished_at is null`,
        ),
      deletions: ({ limit, offset, ...filter }) =>
        readRows(
          batch,
          EventDeletion,
          sql`select person_id as "personId", created_at as "createdAt",
              delete_verified_at as "deleteVerifiedAt"
            from event_deletions where ${matching(filter)}
            order by created_at desc, person_id
            limit ${limit} offset ${offset}`,
        ),
      countDeletions: (filter) =>
        Effect.map(
          readRows(
            batch,
            Count,
            sql`select count(*) as count from event_deletions
              where ${matching(filter)}`,
          ),
          ([row]) => row?.count ?? 0,
        ),
    });
  }),
);
