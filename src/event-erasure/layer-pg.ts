import { Array, Clock, Effect, Layer, Schema } from "effect";
import { SqlSchema } from "effect/sql";
import type { Statement } from "effect/sql/Statement";

import { Sql } from "../db/pg.ts";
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

const matching = (
  sql: Sql,
  { projectId, status, personId }: DeletionFilter,
) => sql`
  project_id = ${projectId}
  ${status === "pending" ? sql`and delete_verified_at is null` : sql``}
  ${status === "completed" ? sql`and delete_verified_at is not null` : sql``}
  ${personId === undefined ? sql`` : sql`and person_id = ${personId}::uuid`}`;

const rows = <Row extends Schema.Constraint>(
  Result: Row,
  statement: () => Statement<unknown>,
) => SqlSchema.findAll({ Request: Schema.Void, Result, execute: statement });

export const EventErasurePg = Layer.effect(
  EventErasure,
  Effect.map(Sql, (sql) => {
    const ago = (ms: number) =>
      sql`now() - make_interval(secs => ${ms / 1000})`;
    const covers = sql`(select covers_through from event_erasure_run
      where id = ${RUN_ID})`;
    const deletedBy = (through: Statement<unknown>) => sql`case
      when cutoff_received_at <= ${through} then cutoff_received_at
      else (select max(earlier) from unnest(event_cutoffs) as earlier
        where earlier <= ${through}) end`;
    const slicesOf = (token: string) => sql`state::jsonb ->> '_tag' = 'Slice'
      and state::jsonb ->> 'token' = ${token}`;
    const current = (run: Run) =>
      sql`id = ${RUN_ID} and started_at::text = ${run.id}`;
    const abandoned = Effect.map(Clock.currentTimeMillis, (since) =>
      encodeState(FileStates.Abandoned({ since })),
    );
    const tag = sql`state::jsonb ->> '_tag'`;
    const isAbandoned = sql`state::jsonb ->> '_tag' = 'Abandoned'`;
    const checked = (run: Run) => sql`${current(run)} and source_token is null
      and clean_sequence is not distinct from ${run.cleanSequence}::bigint`;
    const lockRun = sql`select 1 from event_erasure_run
      where id = ${RUN_ID} for update`;
    const running = (run: Run) =>
      sql`exists (select 1 from event_erasure_run
        where ${current(run)} and finished_at is null)`;
    const put = (run: Run, files: readonly ErasureFile[]) =>
      sql`insert into event_erasure_files (path, state)
        select item ->> 'path', item ->> 'state'
        from jsonb_array_elements(${rowsOf(files)}::jsonb) as item
        where ${running(run)}
        on conflict (path) do update set state = excluded.state`;
    const save = (write: Statement<unknown>) =>
      Effect.asVoid(sql.withTransaction(Effect.andThen(lockRun, write)));
    const arrived = (events: readonly ArrivedEvent[]) => sql`(
      select (item ->> 'projectId')::bigint as project_id,
        item ->> 'distinctId' as distinct_id,
        (item ->> 'receivedAt')::timestamptz as received_at
      from jsonb_array_elements(${JSON.stringify(events)}::jsonb) as item)`;
    const reopenDeletionsOf = (events: readonly ArrivedEvent[]) =>
      sql`update event_deletions set delete_verified_at = null
        where delete_verified_at is not null and (project_id, created_at) in (
          select project_id, cutoff
          from ${arrived(events)} a join basin_erasure e using (project_id, distinct_id)
          cross join unnest(e.event_cutoffs) as cutoff
          where cutoff >= a.received_at)`;
    const holds = (token: string) =>
      sql`exists (select 1 from event_erasure_run
        where id = ${RUN_ID} and source_token = ${token})`;
    const nothingTaken = sql`source_path = null, source_token = null`;
    return EventErasure.of({
      run: ({ everyMs, settleMs }) =>
        Effect.map(
          Effect.andThen(
            sql`insert into event_erasure_run (id, started_at, covers_through)
              select ${RUN_ID}, now(), ${ago(settleMs)}
              where not exists (select 1 from event_erasure_run
                  where finished_at is null or started_at > ${ago(everyMs)})
                and (exists (select 1 from basin_erasure
                    where ${deletedBy(ago(settleMs))} is not null)
                  or exists (select 1 from basin_retention
                    where deleted_at <= ${ago(settleMs)}))
              on conflict (id) do update set started_at = excluded.started_at,
                covers_through = excluded.covers_through, finished_at = null,
                clean_sequence = null, ${nothingTaken}`,
            rows(
              ErasureRun,
              () => sql`select started_at::text as id,
                  source_path as "sourcePath",
                  source_token as "sourceToken",
                  clean_sequence::double precision as "cleanSequence"
                from event_erasure_run
                where id = ${RUN_ID} and finished_at is null`,
            )(),
          ),
          Array.head,
        ),
      covered: Effect.map(
        rows(
          Covered,
          () => sql`select covers_through as through
            from event_erasure_run where id = ${RUN_ID}`,
        )(),
        Array.head,
      ),
      reopen: (events) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* lockRun;
            yield* reopenDeletionsOf(events);
            yield* sql`update event_erasure_run
              set clean_sequence = null
              where id = ${RUN_ID} and exists (select 1
                from ${arrived(events)} a join basin_erasure e using (project_id, distinct_id)
                where ${deletedBy(covers)} >= a.received_at)`;
          }),
        ),
      erased: Effect.all({
        people: rows(
          ErasedPerson,
          () => sql`select project_id::double precision as "projectId",
              distinct_id as "distinctId",
              to_char(${deletedBy(covers)} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as through
            from basin_erasure where ${deletedBy(covers)} is not null`,
        )(),
        projects: Effect.map(
          rows(
            DeletedProject,
            () => sql`select project_id::double precision as id
              from basin_retention where deleted_at <= ${covers}`,
          )(),
          (found) => found.map(({ id }) => id),
        ),
      }),
      files: rows(
        ErasureFile,
        () => sql`select path, state from event_erasure_files
          where ${tag} in ('Abandoned', 'Slice')`,
      )(),
      unread: (limit) =>
        rows(
          ErasureFile,
          () => sql`select path, state from event_erasure_files
            where ${tag} = 'Unread' order by path limit ${limit}`,
        )(),
      found: rows(
        ErasureFile,
        () => sql`select path, state from event_erasure_files
          where ${tag} = 'Read' and state::jsonb -> 'projects' <> '[]'`,
      )(),
      list: (run, files) =>
        save(sql`${put(run, files)}
          where (event_erasure_files.state::jsonb -> 'size',
              event_erasure_files.state::jsonb -> 'uploaded')
            is distinct from (excluded.state::jsonb -> 'size',
              excluded.state::jsonb -> 'uploaded')`),
      markRead: (run, files, events) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* lockRun;
            yield* put(run, files);
            for (const some of Array.chunksOf(events, REOPENED_AT_ONCE)) {
              yield* sql`${reopenDeletionsOf(some)} and ${running(run)}`;
            }
          }),
        ),
      begin: (path, slice) =>
        Effect.asVoid(sql`insert into event_erasure_files (path, state)
          select ${path}, ${encodeState(slice)} where ${holds(slice.token)}`),
      complete: (path, slice) =>
        Effect.asVoid(sql`update event_erasure_files
          set state = ${encodeState(slice)}
          where path = ${path} and ${slicesOf(slice.token)}
            and ${holds(slice.token)}`),
      abandon: (paths) =>
        Effect.flatMap(
          abandoned,
          (state) => sql`insert into event_erasure_files (path, state)
            select path, ${state}
            from jsonb_array_elements_text(${JSON.stringify(paths)}::jsonb) as left_over(path)
            on conflict (path) do update set state = excluded.state`,
        ).pipe(Effect.asVoid),
      forget: (path) =>
        Effect.asVoid(
          sql`delete from event_erasure_files where path = ${path}`,
        ),
      take: (run, path, token) =>
        Effect.asVoid(sql`update event_erasure_run
          set source_path = ${path}, source_token = ${token}
          where ${current(run)} and source_token is null`),
      release: (token) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* lockRun;
            yield* sql`update event_erasure_files set state = ${yield* abandoned}
              where ${slicesOf(token)}`;
            yield* sql`update event_erasure_run set ${nothingTaken}
              where id = ${RUN_ID} and source_token = ${token}`;
          }),
        ),
      swapped: (token) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* lockRun;
            yield* sql`delete from event_erasure_files where ${slicesOf(token)}`;
            yield* sql`update event_erasure_files
              set state = jsonb_set(state::jsonb, '{rewritten}', 'true')::text
              where ${tag} = 'Read' and path = (select source_path
                from event_erasure_run
                where id = ${RUN_ID} and source_token = ${token})`;
            yield* sql`update event_erasure_run set ${nothingTaken},
              clean_sequence = null
              where id = ${RUN_ID} and source_token = ${token}`;
          }),
        ),
      settle: (run, sequence) =>
        Effect.asVoid(sql`update event_erasure_run
          set clean_sequence = ${sequence}
          where ${checked(run)}`),
      finish: (run, blocked) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* lockRun;
            yield* sql`update event_deletions set delete_verified_at =
                case when delete_verified_at is null then now() end
              where (delete_verified_at is not null) = (project_id in (
                  select jsonb_array_elements_text(
                    ${JSON.stringify(blocked)}::jsonb)::bigint))
                and (delete_verified_at is not null
                  or project_id not in (select project_id from basin_lanes))
                and exists (select 1 from event_erasure_run
                  where ${checked(run)} and finished_at is null)
                and created_at <= ${covers}`;
            yield* sql`delete from event_erasure_files
              where not (${isAbandoned}) and exists (select 1 from event_erasure_run
                where ${checked(run)})`;
            yield* sql`update event_erasure_run set finished_at = now()
              where ${checked(run)} and finished_at is null`;
          }),
        ),
      deletions: ({ limit, offset, ...filter }) =>
        rows(
          EventDeletion,
          () => sql`select person_id::text as "personId",
              created_at as "createdAt",
              delete_verified_at as "deleteVerifiedAt"
            from event_deletions where ${matching(sql, filter)}
            order by created_at desc, person_id
            limit ${limit} offset ${offset}`,
        )(),
      countDeletions: (filter) =>
        Effect.map(
          rows(
            Count,
            () => sql`select count(*)::integer as count from event_deletions
              where ${matching(sql, filter)}`,
          )(),
          ([row]) => row?.count ?? 0,
        ),
    });
  }),
);
