import { Effect, Schema } from "effect";

import type { Sql } from "../../db/pg.ts";
import type { SetAsideRecordings } from "../../fold/page.ts";
import { Recordings } from "../../recordings/recordings.ts";
import { MAX_DELETE } from "./blobs.ts";
import type { ReplayStore, SessionRef } from "./replay-store.ts";
import { MAX_DELETED_OBJECTS } from "./replay-store.ts";

export interface QueuedSession extends SessionRef {
  readonly generation: number;
}

export const sessionsJson = (
  sessions: readonly (SessionRef & { readonly generation?: number })[],
): string =>
  JSON.stringify(
    sessions.map((session) => ({
      project_id: session.projectId,
      session_id: session.sessionId,
      generation: session.generation ?? 0,
    })),
  );

const QueuedRow = Schema.Struct({
  projectId: Schema.FiniteFromString,
  sessionId: Schema.String,
  generation: Schema.Finite,
});
const decodeQueued = Schema.decodeUnknownEffect(Schema.Array(QueuedRow));

const queued = (sql: Sql) => sql`
  returning project_id::text as "projectId", session_id as "sessionId",
    generation
`;

const doomed = (sql: Sql, sessions: readonly SessionRef[]) => sql`
  select distinct project_id, session_id
  from jsonb_to_recordset(${sessionsJson(sessions)}::jsonb)
    as r(project_id bigint, session_id text)
`;

export const queueReplayErasures = (
  sql: Sql,
  sessions: readonly SessionRef[],
) =>
  sessions.length === 0
    ? Effect.succeed([])
    : Effect.flatMap(
        sql`
          insert into replay_erasures (project_id, session_id)
          ${doomed(sql, sessions)}
          on conflict (project_id, session_id) do update
            set erased_at = null, generation = replay_erasures.generation + 1,
              resweep_done_at = null, queued_at = now()
          ${queued(sql)}
        `,
        decodeQueued,
      );

export const eraseSetAsideReplays = (
  sql: Sql,
  { cleanup, blocks }: SetAsideRecordings,
) =>
  Effect.gen(function* () {
    const list = JSON.stringify(blocks);
    const named = sql`jsonb_to_recordset(${list}::jsonb) as r("projectId" bigint,
      "sessionId" text, "distinctId" text, "receivedAt" timestamptz)`;
    yield* sql`
      select id from projects where id in (select r."projectId" from ${named})
      order by id for update
    `;
    yield* sql`
      update replay_erasures e set erased_at = null,
        generation = e.generation + 1, resweep_done_at = null, queued_at = now()
      from (${doomed(sql, [...cleanup, ...blocks])}) d
      where e.project_id = d.project_id and e.session_id = d.session_id
    `;
    yield* sql`
      with queued as (
        insert into replay_erasures (project_id, session_id)
        select distinct r."projectId", r."sessionId"
        from ${named}
        join projects p on p.id = r."projectId" and p.deleting_at is null
        join basin_erasure e on e.project_id = r."projectId"
          and e.distinct_id = r."distinctId"
          and r."receivedAt" <= e.recordings_through
        left join session_recordings s on s.project_id = r."projectId"
          and s.session_id = r."sessionId"
        where s.session_id is null or s.distinct_id = r."distinctId"
        on conflict do nothing
        returning project_id, session_id
      ), blocks as (
        delete from session_recording_blocks b using queued q
        where b.project_id = q.project_id and b.session_id = q.session_id
      )
      delete from session_recordings s using queued q
      where s.project_id = q.project_id and s.session_id = q.session_id
    `;
  });

export const tombstoneRecordings = (
  sql: Sql,
  sessions: readonly SessionRef[],
) =>
  Effect.flatMap(
    sql`
      insert into replay_erasures (project_id, session_id)
      ${doomed(sql, sessions)}
      on conflict do nothing
      ${queued(sql)}
    `,
    decodeQueued,
  );

const keyOf = (session: SessionRef) =>
  `${session.projectId}:${session.sessionId}`;

export const eraseReplays = Effect.fn("eraseReplays")(function* eraseReplays(
  replays: ReplayStore["Service"],
  sessions: readonly QueuedSession[],
) {
  if (sessions.length === 0) {
    return { objects: 0, emptied: [], erased: 0 };
  }
  const deleted = yield* replays.deleteSessions(sessions);
  const emptied = new Set(deleted.emptied.map(keyOf));
  const done = sessions.filter((session) => emptied.has(keyOf(session)));
  const erased = yield* (yield* Recordings).markErased(done);
  return { ...deleted, erased };
});

export const eraseNowOrLater = (
  replays: ReplayStore["Service"],
  sessions: readonly QueuedSession[],
) =>
  eraseReplays(replays, sessions).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(
        "erased recordings' objects stay queued for the scheduled run",
        error,
      ),
    ),
  );

export const ERASURE_LANDING_MS = 135_000;

// https://developers.cloudflare.com/workers/platform/limits/#subrequests
export const WORKER_SUBREQUESTS = 10_000;
export const REPLAY_R2_CALLS = WORKER_SUBREQUESTS / 10;

export const sessionR2Calls = (objects: number) =>
  1 + 2 * Math.ceil(objects / MAX_DELETE);

const SESSION_R2_CALLS_MAX = sessionR2Calls(MAX_DELETED_OBJECTS);

export const resweepClosedErasures = Effect.fn("resweepClosedErasures")(
  function* resweep(
    replays: ReplayStore["Service"],
    perBatch: number,
    r2Calls: number,
    landingMs: number,
  ) {
    const recordings = yield* Recordings;
    let budget = r2Calls;
    let sessions = 0;
    let objects = 0;
    while (budget >= SESSION_R2_CALLS_MAX) {
      const page = yield* recordings.unsweptErasures(perBatch, landingMs);
      if (page.length === 0) {
        return { sessions, objects, caughtUp: true };
      }
      for (const session of page) {
        let emptied = false;
        while (!emptied) {
          if (budget < SESSION_R2_CALLS_MAX) {
            return { sessions, objects, caughtUp: false };
          }
          const deleted = yield* replays.deleteSessions([session]);
          budget -= sessionR2Calls(deleted.objects);
          objects += deleted.objects;
          emptied = deleted.emptied.length > 0;
        }
        yield* recordings.markReswept(session);
        sessions += 1;
      }
    }
    return { sessions, objects, caughtUp: false };
  },
);
