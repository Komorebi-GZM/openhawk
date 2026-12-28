import { Effect, Layer } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import { postgresErrorOf, Sql, sqlStateOf } from "../db/pg.ts";
import {
  advanceRetention,
  fenceDeletedProject,
  lockActiveProject,
} from "../server/storage/erasure-fences.ts";
import {
  queueReplayErasures,
  eraseSetAsideReplays,
  tombstoneRecordings,
} from "../server/storage/replay-erasures.ts";
import type {
  CommandHandlers,
  FoldCommand,
  FoldOutcome,
  Quarantined,
} from "./fold.ts";
import {
  applyWith,
  BLOCKS_PER_DELETE,
  Fold,
  FoldFailed,
  noteSkippedMerges,
} from "./fold.ts";
import { deletePersons } from "./layer-pg-persons.ts";
import type { FoldPage } from "./page.ts";
import { pageJson, recordingsOf } from "./page.ts";

const messageOf = (error: unknown): string => {
  const origin = postgresErrorOf(error);
  return origin instanceof Error ? origin.message : String(origin);
};

const failed = (error: unknown) =>
  new FoldFailed({
    state: sqlStateOf(error),
    message: messageOf(error),
    cause: error,
  });

const quarantinedBy = (sql: Sql, { expected, next, projects }: FoldPage) =>
  sql<Quarantined>`
    select project_id::float8 as "projectId", rows, sqlstate, error
    from basin_fold_quarantine
    where next = ${JSON.stringify(next)}::jsonb
      and position is not distinct from
        ${expected === null ? null : JSON.stringify(expected)}::jsonb
      and project_id in (select jsonb_array_elements_text(
        ${JSON.stringify(projects.map(({ id }) => id))}::jsonb)::bigint)`;

const foldPage = (sql: Sql, page: FoldPage) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      readonly moved: boolean;
      readonly skipped: string | null;
    }>`select moved, current_setting('openhawk.skipped_merges', true) as skipped
      from openhawk_fold_page(${pageJson(page)}::jsonb) moved`;
    if (row?.moved !== true) {
      return { _tag: "CursorMoved" } satisfies FoldOutcome;
    }
    yield* noteSkippedMerges(Number(row.skipped));
    if (page.set_aside === undefined) {
      return { _tag: "Applied", quarantined: [] } satisfies FoldOutcome;
    }
    const quarantined = yield* quarantinedBy(sql, page);
    yield* eraseSetAsideReplays(
      sql,
      recordingsOf(
        page,
        quarantined.map(({ projectId }) => projectId),
      ),
    );
    return { _tag: "Applied", quarantined } satisfies FoldOutcome;
  });

const applyPage = (sql: Sql) => (page: FoldPage) =>
  (page.set_aside === undefined
    ? foldPage(sql, page)
    : sql.withTransaction(foldPage(sql, page))
  ).pipe(Effect.mapError(failed));

const deleteRecordingRows = (
  sql: Sql,
  projectId: number,
  sessionIds: readonly string[],
  expiredBy: string | null = null,
) => sql<{ readonly sessionId: string }>`
  with doomed as (
    delete from session_recordings
    where project_id = ${projectId} and session_id in (
      select jsonb_array_elements_text(${JSON.stringify(sessionIds)}::jsonb))
      and (${expiredBy}::timestamptz is null
        or expires_at < ${expiredBy}::timestamptz)
    returning session_id
  ), blocks as (
    delete from session_recording_blocks
    where project_id = ${projectId} and session_id in (select session_id from doomed)
  )
  select session_id as "sessionId" from doomed
`;

const deleteExpiredBlocks = (
  sql: Sql,
  { projectId, sessionIds, now }: FoldCommand<"ExpireRecordings">,
) => sql`
  delete from session_recording_blocks where ctid = any(array(
    select b.ctid from session_recordings r
    join session_recording_blocks b using (project_id, session_id)
    where r.project_id = ${projectId} and r.session_id in (
      select jsonb_array_elements_text(${JSON.stringify(sessionIds)}::jsonb))
      and r.expires_at < ${now}::timestamptz
    limit ${BLOCKS_PER_DELETE}))
  returning 1`;

const whileActive = <Value, Failure>(
  sql: Sql,
  projectId: number,
  effect: Effect.Effect<Value, Failure>,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const locked = yield* lockActiveProject(sql, projectId);
      return locked.length === 0 ? null : yield* effect;
    }),
  );

const handlersOf = (sql: Sql): CommandHandlers<QueryFailure> => ({
  DeletePersons: (command) =>
    Effect.map(
      whileActive(sql, command.projectId, deletePersons(sql, command)),
      (deleted) => deleted ?? { found: 0, sessions: [] },
    ),
  DeleteRecordings: ({ projectId, sessionIds }) =>
    Effect.map(
      whileActive(
        sql,
        projectId,
        Effect.andThen(
          deleteRecordingRows(sql, projectId, sessionIds),
          tombstoneRecordings(
            sql,
            sessionIds.map((sessionId) => ({ projectId, sessionId })),
          ),
        ),
      ),
      (tombstoned) => tombstoned ?? [],
    ),
  ExpireRecordings: (command) =>
    Effect.gen(function* () {
      const { projectId, sessionIds, now } = command;
      yield* whileActive(
        sql,
        projectId,
        deleteExpiredBlocks(sql, command),
      ).pipe(
        Effect.repeat({
          while: (deleted) => deleted?.length === BLOCKS_PER_DELETE,
        }),
      );
      const queued = yield* whileActive(
        sql,
        projectId,
        Effect.flatMap(
          deleteRecordingRows(sql, projectId, sessionIds, now),
          (expired) =>
            queueReplayErasures(
              sql,
              expired.map(({ sessionId }) => ({ projectId, sessionId })),
            ),
        ),
      );
      return queued ?? [];
    }),
  ReassignGroup: ({ projectId, index, from, to }) =>
    Effect.map(
      whileActive(
        sql,
        projectId,
        Effect.gen(function* () {
          const updated = yield* sql`update group_type_mappings set
            group_type = ${to}, assigned_at = clock_timestamp(), created_at = now()
            where project_id = ${projectId} and group_type_index = ${index}
              and group_type = ${from}
              and not exists (select 1 from group_type_mappings
                where project_id = ${projectId} and group_type = ${to})
            returning group_type_index`;
          if (updated.length === 0) {
            return "NotCurrent" as const;
          }
          yield* sql`insert into group_type_reassignments
            (project_id, group_type_index, from_type, to_type, reassigned_at)
            select project_id, group_type_index, ${from}, group_type, assigned_at
            from group_type_mappings
            where project_id = ${projectId} and group_type_index = ${index}`;
          yield* sql`delete from groups where project_id = ${projectId} and group_type_index = ${index}`;
          return "Reassigned" as const;
        }),
      ),
      (outcome) => outcome ?? "ProjectUnavailable",
    ),
  AdvanceRetention: ({ projectId, now }) =>
    Effect.asVoid(advanceRetention(sql, projectId, now)),
  FenceDeletedProject: ({ projectId }) =>
    Effect.map(
      fenceDeletedProject(sql, projectId),
      (fenced) => fenced.length > 0,
    ),
  RotateReceipts: ({ behind }) =>
    Effect.map(
      sql<{
        readonly rotated: boolean;
      }>`select openhawk_rotate_receipts(${behind}) as rotated`,
      ([row]) => row?.rotated === true,
    ),
});

export const FoldPg: Layer.Layer<Fold, never, Sql> = Layer.effect(
  Fold,
  Effect.map(Sql, (sql) => ({
    applyPage: applyPage(sql),
    apply: applyWith(handlersOf(sql)),
  })),
);
