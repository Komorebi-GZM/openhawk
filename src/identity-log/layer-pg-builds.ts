import { Effect, Layer } from "effect";

import { Sql } from "../db/pg.ts";
import type { BlockedFold } from "../fold/fold.ts";
import {
  IDENTITY_STATUS_ID,
  IdentityBuilds,
  pointerOf,
} from "./identity-builds.ts";
import type { Pointer } from "./identity-builds.ts";

type PointerText = Record<string, string | number | null>;

const pointerFrom = (row: PointerText): Pointer => {
  const num = (key: string) => Number(row[key] ?? 0);
  const text = (key: string) => {
    const value = row[key] ?? null;
    return value === null ? null : String(value);
  };
  const age = (key: string) => (text(key) === null ? null : num(key));
  return pointerOf({
    head: num("head"),
    published: num("published"),
    buildId: text("buildId"),
    batch: num("batch"),
    claimed: num("claimed"),
    rows: num("rows"),
    checksum: num("checksum"),
    baseRows: num("baseRows"),
    baseAgeMs: age("baseAgeMs"),
    deltaFiles: num("deltaFiles"),
    deltaBytes: num("deltaBytes"),
    leased: text("leased") === "true",
    pendingId: text("pendingId"),
    pendingBatch: num("pendingBatch"),
    pendingRows: num("pendingRows"),
    pendingChecksum: num("pendingChecksum"),
    pendingAliases: num("pendingAliases"),
    pendingPublished: num("pendingPublished"),
    pendingFiles: num("pendingFiles"),
    pendingBytes: num("pendingBytes"),
    pendingAgeMs: age("pendingAgeMs"),
  });
};

const interval = (ms: number) => `${String(ms)} milliseconds`;

const idsOf = (rows: readonly { id: string }[]) =>
  rows.map((row) => Number(row.id));

export const IdentityBuildsPg = Layer.effect(
  IdentityBuilds,
  Effect.map(Sql, (sql) =>
    IdentityBuilds.of({
      behind: (limit) =>
        Effect.map(
          sql<{ id: string }>`
            select s.project_id::text as id from basin_identity_state s
            join projects p on p.id = s.project_id
            where (s.head > s.published or s.pending_id is not null)
              and p.deleting_at is null
            order by (row_number() over (order by s.project_id) - 1
              + floor(extract(epoch from now()) / 60)::bigint) % (count(*) over ())
            limit ${limit}
          `,
          idsOf,
        ),
      compactable: (soft, limit) =>
        Effect.map(
          sql<{ id: string }>`
            select s.project_id::text as id from basin_identity_state s
            join projects p on p.id = s.project_id
            where p.deleting_at is null and (
              exists (select 1 from basin_identity_candidates c where c.project_id = s.project_id)
              or (s.build_id is not null and s.build_batch > 0 and (
                s.build_rows - s.build_base_rows >= ${soft.rows}
                or s.build_delta_bytes >= ${soft.bytes}
                or greatest(s.build_delta_files, s.build_batch) >= ${soft.files}
                or (${soft.ageMs ?? -1} >= 0 and s.build_base_at < now() - ${interval(soft.ageMs ?? 0)}::interval))))
            order by (row_number() over (order by s.project_id) - 1
              + floor(extract(epoch from now()) / 60)::bigint) % (count(*) over ())
            limit ${limit}
          `,
          idsOf,
        ),
      pointer: (projectId) =>
        Effect.map(
          sql<PointerText>`
            select s.head::text as head, s.published::text as published,
              s.build_id as "buildId", s.build_batch as batch,
              s.build_claimed as claimed, s.build_rows::text as rows,
              s.build_checksum::text as checksum,
              s.build_base_rows::text as "baseRows",
              (extract(epoch from now() - s.build_base_at) * 1000)::bigint::text as "baseAgeMs",
              s.build_delta_files as "deltaFiles", s.build_delta_bytes::text as "deltaBytes",
              exists (select 1 from basin_identity_candidates c
                where c.project_id = s.project_id and c.lease_until > now()) as leased,
              s.pending_id as "pendingId",
              s.pending_batch as "pendingBatch", s.pending_rows::text as "pendingRows",
              s.pending_checksum::text as "pendingChecksum",
              s.pending_aliases::text as "pendingAliases",
              s.pending_published::text as "pendingPublished",
              s.pending_files as "pendingFiles", s.pending_bytes::text as "pendingBytes",
              (extract(epoch from now() - s.pending_at) * 1000)::bigint::text as "pendingAgeMs"
            from basin_identity_state s join projects p on p.id = s.project_id
            where s.project_id = ${projectId} and p.deleting_at is null
          `,
          ([row]) => (row === undefined ? undefined : pointerFrom(row)),
        ),
      claimBatch: (projectId, pointer) =>
        Effect.map(
          sql`
            update basin_identity_state s set build_claimed = ${pointer.batch + 1}
            where s.project_id = ${projectId} and s.build_id = ${pointer.buildId}
              and s.build_batch = ${pointer.batch} and s.build_claimed = ${pointer.batch}
              and s.published = ${pointer.published} and s.pending_id is null
              and not exists (select 1 from basin_identity_candidates c
                where c.project_id = s.project_id and c.lease_until > now())
            returning 1
          `,
          (rows) => rows.length === 1,
        ),
      recordPending: (projectId, pointer, pending) =>
        Effect.map(
          sql`
            update basin_identity_state s set pending_id = ${pending.id},
              pending_batch = ${pending.batch}, pending_rows = ${pending.rows},
              pending_checksum = ${pending.checksum},
              pending_aliases = ${pending.aliases},
              pending_published = ${pending.published},
              pending_files = ${pending.files}, pending_bytes = ${pending.bytes},
              pending_at = now()
            where s.project_id = ${projectId} and s.pending_id is null
              and s.published = ${pointer.published}
              and s.build_id is not distinct from ${pointer.buildId}
              and s.build_batch = ${pointer.batch}
            returning 1
          `,
          (rows) => rows.length === 1,
        ),
      dropPending: (projectId, pending) =>
        Effect.asVoid(sql`
          update basin_identity_state set pending_id = null, pending_at = null,
            pending_files = 0, pending_bytes = 0
          where project_id = ${projectId} and pending_id = ${pending.id}
            and pending_batch = ${pending.batch}
        `),
      promote: (projectId, pending) =>
        Effect.map(
          sql`
            update basin_identity_state s set
              build_batch = ${pending.batch}, build_claimed = ${pending.batch},
              build_rows = ${pending.rows}, build_checksum = ${pending.checksum},
              build_delta_files = s.build_delta_files + ${pending.files},
              build_delta_bytes = s.build_delta_bytes + ${pending.bytes},
              published = ${pending.published}, published_at = now(),
              pending_id = null, pending_at = null, pending_files = 0, pending_bytes = 0
            where s.project_id = ${projectId} and s.pending_id = ${pending.id}
              and s.pending_batch = ${pending.batch}
              and s.published <= ${pending.published}
              and s.build_id = ${pending.id}
              and s.build_batch = ${pending.batch - 1}
              and exists (select 1 from projects p
                where p.id = s.project_id and p.deleting_at is null)
            returning 1
          `,
          (rows) => rows.length === 1,
        ),
      collectable: ({ graceMs, limit, projectId }) =>
        Effect.map(
          sql<{ projectId: string; buildId: string }>`
            select b.project_id::text as "projectId", b.build_id as "buildId"
            from basin_identity_builds b
            where b.state = 'retired'
              and (${projectId ?? null}::bigint is null or b.project_id = ${projectId ?? null})
              and b.retired_at <= now() - ${interval(graceMs)}::interval
              and not exists (select 1 from basin_identity_pins p
                where p.project_id = b.project_id and p.build_id = b.build_id
                  and p.expires_at > now())
              and not exists (select 1 from basin_identity_state s
                where s.project_id = b.project_id and s.build_id = b.build_id)
              and not exists (select 1 from basin_identity_candidates c
                where c.project_id = b.project_id and c.build_id = b.build_id)
            order by b.retired_at, b.build_id limit ${limit}
          `,
          (rows) =>
            rows.map((row) => ({ ...row, projectId: Number(row.projectId) })),
        ),
      markCollected: ({ projectId, buildId }) =>
        Effect.asVoid(sql`
          update basin_identity_builds set state = 'collected'
          where project_id = ${projectId} and build_id = ${buildId}
            and state = 'retired'
        `),
      dropOldPins: Effect.asVoid(
        sql`delete from basin_identity_pins where expires_at < now() - interval '1 day'`,
      ),
      recordFailure: ({ projectId, error }) =>
        Effect.map(
          sql<BlockedFold>`
            insert into basin_fold_status (id, failures, error, cursor, blocked_since, updated_at)
            values (${IDENTITY_STATUS_ID}, 1, ${error}, ${JSON.stringify({ projectId })}::jsonb, now(), now())
            on conflict (id) do update set
              failures = basin_fold_status.failures + 1,
              error = excluded.error,
              cursor = excluded.cursor,
              updated_at = excluded.updated_at
            where basin_fold_status.cursor = excluded.cursor
              or excluded.cursor->>'projectId' is null
            returning failures, blocked_since as "blockedSince"
          `,
          ([row]) => row ?? null,
        ),
      clearFailure: (runFailed) =>
        Effect.map(
          sql<BlockedFold>`
            delete from basin_fold_status f
            where f.id = ${IDENTITY_STATUS_ID} and case
              when f.cursor->>'projectId' is null then not ${runFailed}::boolean
              else not exists (
                select 1 from basin_identity_state s
                join projects p on p.id = s.project_id
                where s.project_id = (f.cursor->>'projectId')::bigint
                  and p.deleting_at is null
                  and (exists (select 1 from basin_identity_candidates c
                      where c.project_id = s.project_id)
                    or ((s.head > s.published or s.pending_id is not null)
                      and (s.published_at is null or s.published_at <= f.updated_at))))
              end
            returning failures, blocked_since as "blockedSince"
          `,
          ([row]) => row ?? null,
        ),
    }),
  ),
);
