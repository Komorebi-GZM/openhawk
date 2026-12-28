import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import type { Sql } from "../db/pg.ts";
import {
  clearGeneratedLabels,
  fenceAliases,
} from "../server/storage/erasure-fences.ts";
import { queueReplayErasures } from "../server/storage/replay-erasures.ts";
import type { FoldCommand } from "./fold.ts";

const IdRow = Schema.Struct({ id: Schema.String });
const DistinctIdRow = Schema.Struct({ distinctId: Schema.String });
const TimeRow = Schema.Struct({ at: Schema.String });
const SessionIdRow = Schema.Struct({ sessionId: Schema.String });

const personIdsOf = (
  sql: Sql,
  { projectId, target }: FoldCommand<"DeletePersons">,
) => {
  const found = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: IdRow,
    execute: (values) =>
      "personIds" in target
        ? sql`
            select id::text as id from persons
            where project_id = ${projectId} and id in ${sql.in(values)}
          `
        : sql`
            select distinct person_id::text as id from person_distinct_ids
            where project_id = ${projectId}
              and distinct_id in ${sql.in(values)}
          `,
  });
  const values = "personIds" in target ? target.personIds : target.distinctIds;
  return values.length === 0
    ? Effect.succeed([])
    : Effect.map(found(values), (rows) => rows.map(({ id }) => id));
};

const distinctIdsOf = (
  sql: Sql,
  projectId: number,
  personIds: readonly string[],
) =>
  personIds.length === 0
    ? Effect.succeed([])
    : Effect.map(
        SqlSchema.findAll({
          Request: Schema.Array(Schema.String),
          Result: DistinctIdRow,
          execute: (values) => sql`
            select distinct_id as "distinctId" from person_distinct_ids
            where project_id = ${projectId} and person_id in ${sql.in(values)}
          `,
        })(personIds),
        (rows) => rows.map(({ distinctId }) => distinctId),
      );

const deleteRecordingsOf = (
  sql: Sql,
  projectId: number,
  distinctIds: readonly string[],
) =>
  SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: SessionIdRow,
    execute: (values) => sql`
      with doomed as (
        delete from session_recordings
        where project_id = ${projectId}
          and distinct_id in (select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))
        returning session_id
      ), blocks as (
        delete from session_recording_blocks
        where project_id = ${projectId} and session_id in (select session_id from doomed)
      )
      select session_id as "sessionId" from doomed
    `,
  })(distinctIds);

const timeNow = (sql: Sql) =>
  Effect.map(
    SqlSchema.findOne({
      Request: Schema.Void,
      Result: TimeRow,
      execute: () => sql`select statement_timestamp()::text as at`,
    })(),
    ({ at }) => at,
  ).pipe(Effect.catchTag("NoSuchElementError", Effect.die));

export const deletePersons = (
  sql: Sql,
  command: FoldCommand<"DeletePersons">,
) =>
  Effect.gen(function* () {
    const { projectId, target, flags } = command;
    const personIds = yield* personIdsOf(sql, command);
    const distinctIds = [
      ...new Set([
        ...(yield* distinctIdsOf(sql, projectId, personIds)),
        ...("distinctIds" in target ? target.distinctIds : []),
      ]),
    ];
    const at = yield* timeNow(sql);
    if (distinctIds.length > 0) {
      yield* fenceAliases(sql, projectId, distinctIds, flags, at);
      if (flags.deleteEvents) {
        yield* clearGeneratedLabels(sql, projectId);
      }
    }
    if (flags.deleteEvents && personIds.length > 0) {
      yield* sql`
        insert into event_deletions (project_id, person_id, created_at)
        select ${projectId}, id, ${at}::timestamptz
        from persons
        where project_id = ${projectId} and id in ${sql.in(personIds)}
        on conflict (project_id, person_id) do update set
          created_at = excluded.created_at, delete_verified_at = null
      `;
    }
    const deleted =
      flags.deleteRecordings && distinctIds.length > 0
        ? yield* deleteRecordingsOf(sql, projectId, distinctIds)
        : [];
    const sessions = yield* queueReplayErasures(
      sql,
      deleted.map(({ sessionId }) => ({ projectId, sessionId })),
    );
    if (!flags.keepPerson && personIds.length > 0) {
      yield* sql`
        delete from person_distinct_ids
        where project_id = ${projectId} and person_id in ${sql.in(personIds)}
      `;
      yield* sql`
        delete from persons
        where project_id = ${projectId} and id in ${sql.in(personIds)}
      `;
    }
    return { found: personIds.length, sessions };
  });
