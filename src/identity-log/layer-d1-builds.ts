import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";

import { ageMs, batchWhile, D1, fromNow, readRows } from "../db/d1.ts";
import { now } from "../db/tables/sqlite/time.ts";
import {
  IDENTITY_STATUS_ID,
  IdentityBuilds,
  PointerRow,
  pointerOf,
  RetiredBuild,
} from "./identity-builds.ts";
import type { Pointer } from "./identity-builds.ts";

const DAY_MS = 86_400_000;

const Id = Schema.Struct({ id: Schema.Finite });

const Blocked = Schema.Struct({
  failures: Schema.Finite,
  blockedSince: Schema.DateFromString,
});

const inTurn = (limit: number) => sql`
  order by (row_number() over (order by s.project_id) - 1
    + cast(unixepoch() / 60 as integer)) % (count(*) over ())
  limit ${limit}`;

const suspected = (projectId: number, recheckMs = 0) => sql`exists (
  select 1 from basin_identity_builds b
  join basin_identity_state c
    on c.project_id = b.project_id and c.build_id = b.build_id
  where b.project_id = ${projectId} and b.state = 'suspect'
    and b.retired_at > coalesce(c.published_at, '')
    and b.retired_at <= ${fromNow(-recheckMs)})`;

const unchanged = (projectId: number, pointer: Pointer) => sql`exists (
  select 1 from basin_identity_state s where s.project_id = ${projectId}
    and s.build_id = ${pointer.buildId} and s.build_batch = ${pointer.batch}
    and s.published = ${pointer.published})`;

export const IdentityBuildsD1 = Layer.effect(
  IdentityBuilds,
  Effect.map(D1, (database) => {
    const { batch } = database;
    const run = (statement: SQL) => Effect.asVoid(batch([statement]));
    const changed = (statement: SQL) =>
      Effect.map(
        batch([sql`${statement} returning 1 as changed`]),
        ([rows = []]) => rows.length === 1,
      );
    const ids = (statement: SQL) =>
      Effect.map(readRows(batch, Id, statement), (rows) =>
        rows.map((row) => row.id),
      );
    return IdentityBuilds.of({
      behind: (limit) =>
        ids(sql`select s.project_id as id from basin_identity_state s
          join projects p on p.id = s.project_id
          where (s.head > s.published or s.pending_id is not null)
            and p.deleting_at is null ${inTurn(limit)}`),
      compactable: (soft, limit) =>
        ids(sql`select s.project_id as id from basin_identity_state s
          join projects p on p.id = s.project_id
          where p.deleting_at is null and (
            exists (select 1 from basin_identity_candidates c where c.project_id = s.project_id)
            or (s.build_id is not null and s.build_batch > 0 and (
              s.build_rows - s.build_base_rows >= ${soft.rows}
              or s.build_delta_bytes >= ${soft.bytes}
              or max(s.build_delta_files, s.build_batch) >= ${soft.files}
              ${soft.ageMs === undefined ? sql`` : sql`or s.build_base_at < ${fromNow(-soft.ageMs)}`})))
          ${inTurn(limit)}`),
      lakeCheck: {
        due: (minute, recheckMs) =>
          ids(sql`select s.project_id as id from basin_identity_state s
            join projects p on p.id = s.project_id
            where s.build_id is not null and p.deleting_at is null
              and (s.project_id % 60 = ${minute}
                or (s.project_id, s.build_id) in (select b.project_id, b.build_id
                  from basin_identity_builds b where b.state = 'suspect'
                    and b.retired_at <= ${fromNow(-recheckMs)}))`),
        found: (projectId, buildId) =>
          run(sql`update basin_identity_builds
            set state = 'active', retired_at = null
            where project_id = ${projectId} and build_id = ${buildId}
              and state = 'suspect'`),
        suspect: (projectId, pointer) =>
          run(sql`update basin_identity_builds
            set state = 'suspect', retired_at = ${now}
            where project_id = ${projectId} and build_id = ${pointer.buildId}
              and state in ('active', 'suspect')
              and ${unchanged(projectId, pointer)}
              and not ${suspected(projectId)}`),
        forget: (projectId, pointer, recheckMs) =>
          Effect.map(
            batchWhile(
              database,
              sql`${unchanged(projectId, pointer)}
                and ${suspected(projectId, recheckMs)}`,
              [
                sql`update basin_identity_state set build_id = null,
                    pending_id = null, pending_at = null, pending_files = 0,
                    pending_bytes = 0, published = 0
                  where project_id = ${projectId}`,
                sql`update basin_identity_builds
                  set state = 'retired', retired_at = ${now}
                  where project_id = ${projectId} and (build_id = ${pointer.buildId}
                    or build_id in (select c.build_id
                      from basin_identity_candidates c
                      where c.project_id = ${projectId}))`,
                sql`delete from basin_identity_candidates
                  where project_id = ${projectId}`,
              ],
            ),
            Option.isSome,
          ),
      },
      pointer: (projectId) =>
        Effect.map(
          readRows(
            batch,
            PointerRow,
            sql`select s.head, s.published, s.build_id as "buildId",
                s.build_batch as batch, s.build_claimed as claimed,
                s.build_rows as rows, s.build_checksum as checksum,
                s.build_base_rows as "baseRows",
                ${ageMs(sql`s.build_base_at`)} as "baseAgeMs",
                s.build_delta_files as "deltaFiles",
                s.build_delta_bytes as "deltaBytes",
                exists (select 1 from basin_identity_candidates c
                  where c.project_id = s.project_id and c.lease_until > ${now}) as leased,
                s.pending_id as "pendingId", s.pending_batch as "pendingBatch",
                s.pending_rows as "pendingRows",
                s.pending_checksum as "pendingChecksum",
                s.pending_aliases as "pendingAliases",
                s.pending_published as "pendingPublished",
                s.pending_files as "pendingFiles",
                s.pending_bytes as "pendingBytes",
                ${ageMs(sql`s.pending_at`)} as "pendingAgeMs"
              from basin_identity_state s join projects p on p.id = s.project_id
              where s.project_id = ${projectId} and p.deleting_at is null`,
          ),
          ([row]) => (row === undefined ? undefined : pointerOf(row)),
        ),
      claimBatch: (projectId, pointer) =>
        changed(sql`update basin_identity_state set build_claimed = ${pointer.batch + 1}
          where project_id = ${projectId} and build_id = ${pointer.buildId}
            and build_batch = ${pointer.batch} and build_claimed = ${pointer.batch}
            and published = ${pointer.published} and pending_id is null
            and not exists (select 1 from basin_identity_candidates c
              where c.project_id = ${projectId} and c.lease_until > ${now})`),
      recordPending: (projectId, pointer, pending) =>
        changed(sql`update basin_identity_state set pending_id = ${pending.id},
            pending_batch = ${pending.batch}, pending_rows = ${pending.rows},
            pending_checksum = ${pending.checksum},
            pending_aliases = ${pending.aliases},
            pending_published = ${pending.published},
            pending_files = ${pending.files}, pending_bytes = ${pending.bytes},
            pending_at = ${now}
          where project_id = ${projectId} and pending_id is null
            and published = ${pointer.published}
            and build_id is ${pointer.buildId}
            and build_batch = ${pointer.batch}`),
      dropPending: (projectId, pending) =>
        run(sql`update basin_identity_state set pending_id = null,
            pending_at = null, pending_files = 0, pending_bytes = 0
          where project_id = ${projectId} and pending_id = ${pending.id}
            and pending_batch = ${pending.batch}`),
      promote: (projectId, pending) =>
        changed(sql`update basin_identity_state set
            build_batch = ${pending.batch}, build_claimed = ${pending.batch},
            build_rows = ${pending.rows}, build_checksum = ${pending.checksum},
            build_delta_files = build_delta_files + ${pending.files},
            build_delta_bytes = build_delta_bytes + ${pending.bytes},
            published = ${pending.published}, published_at = ${now},
            pending_id = null, pending_at = null, pending_files = 0,
            pending_bytes = 0
          where project_id = ${projectId} and pending_id = ${pending.id}
            and pending_batch = ${pending.batch}
            and published <= ${pending.published}
            and build_id = ${pending.id} and build_batch = ${pending.batch - 1}
            and exists (select 1 from projects p
              where p.id = ${projectId} and p.deleting_at is null)`),
      collectable: ({ graceMs, limit, projectId }) =>
        readRows(
          batch,
          RetiredBuild,
          sql`select b.project_id as "projectId", b.build_id as "buildId"
            from basin_identity_builds b
            where b.state = 'retired'
              ${projectId === undefined ? sql`` : sql`and b.project_id = ${projectId}`}
              and b.retired_at <= ${fromNow(-graceMs)}
              and not exists (select 1 from basin_identity_pins p
                where p.project_id = b.project_id and p.build_id = b.build_id
                  and p.expires_at > ${now})
              and not exists (select 1 from basin_identity_state s
                where s.project_id = b.project_id and s.build_id = b.build_id)
              and not exists (select 1 from basin_identity_candidates c
                where c.project_id = b.project_id and c.build_id = b.build_id)
            order by b.retired_at, b.build_id limit ${limit}`,
        ),
      markCollected: ({ projectId, buildId }) =>
        run(sql`update basin_identity_builds
          set state = 'collected'
          where project_id = ${projectId} and build_id = ${buildId}
            and state = 'retired'`),
      dropOldPins: run(
        sql`delete from basin_identity_pins where expires_at < ${fromNow(-DAY_MS)}`,
      ),
      recordFailure: ({ projectId, error }) =>
        Effect.map(
          readRows(
            batch,
            Blocked,
            sql`insert into basin_fold_status
                (id, failures, error, cursor, blocked_since, updated_at)
              values (${IDENTITY_STATUS_ID}, 1, ${error},
                ${JSON.stringify({ projectId })}, ${now}, ${now})
              on conflict (id) do update set
                failures = basin_fold_status.failures + 1,
                error = excluded.error,
                cursor = excluded.cursor,
                updated_at = excluded.updated_at
              where basin_fold_status.cursor = excluded.cursor
                or excluded.cursor->>'projectId' is null
              returning failures, blocked_since as "blockedSince"`,
          ),
          ([row]) => row ?? null,
        ),
      clearFailure: (runFailed) =>
        Effect.map(
          readRows(
            batch,
            Blocked,
            sql`delete from basin_fold_status
              where id = ${IDENTITY_STATUS_ID} and case
                when cursor->>'projectId' is null then ${runFailed ? 0 : 1}
                else not exists (
                  select 1 from basin_identity_state s
                  join projects p on p.id = s.project_id
                  where s.project_id = basin_fold_status.cursor->>'projectId'
                    and p.deleting_at is null
                    and (exists (select 1 from basin_identity_candidates c
                        where c.project_id = s.project_id)
                      or ((s.head > s.published or s.pending_id is not null)
                        and (s.published_at is null
                          or s.published_at <= basin_fold_status.updated_at))))
                end
              returning failures, blocked_since as "blockedSince"`,
          ),
          ([row]) => row ?? null,
        ),
    });
  }),
);
