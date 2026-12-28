import { Effect, Layer, Schema } from "effect";

import { Sql } from "../db/pg.ts";
import type { Pointer } from "./identity-builds.ts";
import { Candidate, IdentityCandidates } from "./identity-candidates.ts";
import type { WorkerKey } from "./identity-candidates.ts";

const stageOf = Schema.decodeUnknownSync(Candidate.fields.stage);
const flag = (value: unknown) => value === true || value === "true";

type CandidateText = Record<string, string | number | boolean | null>;

const candidateFrom = (row: CandidateText): Candidate => {
  const num = (key: string) => Number(row[key] ?? 0);
  const worker = row["worker"] ?? null;
  return {
    buildId: String(row["buildId"]),
    capture: num("capture"),
    resumeAfter:
      typeof row["resumeAfter"] === "string" ? row["resumeAfter"] : null,
    catchupTarget: num("catchupTarget"),
    stage: stageOf(String(row["stage"])),
    baseRows: num("baseRows"),
    baseChecksum: num("baseChecksum"),
    batch: num("batch"),
    claimed: num("claimed"),
    rows: num("rows"),
    checksum: num("checksum"),
    covered: num("covered"),
    deltaFiles: num("deltaFiles"),
    deltaBytes: num("deltaBytes"),
    pendingBatch: num("pendingBatch"),
    pendingRows: num("pendingRows"),
    pendingChecksum: num("pendingChecksum"),
    pendingAliases: num("pendingAliases"),
    pendingCovered: num("pendingCovered"),
    pendingFiles: num("pendingFiles"),
    pendingBytes: num("pendingBytes"),
    pendingAgeMs: num("pendingAgeMs"),
    losses: num("losses"),
    worker: worker === null ? null : String(worker),
    workerLive: flag(row["workerLive"]),
    leased: flag(row["leased"]),
    leaseTaken: flag(row["leaseTaken"]),
  };
};

const interval = (ms: number) => `${String(ms)} milliseconds`;

const swap = (
  sql: Sql,
  { projectId, buildId, worker }: WorkerKey,
  pointer: Pointer,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{ published: string }>`
        update basin_identity_state s set build_id = c.build_id,
          build_batch = c.batch, build_claimed = c.batch,
          build_rows = c.rows, build_checksum = c.checksum,
          build_base_rows = c.base_rows, build_base_checksum = c.base_checksum,
          build_base_at = now(), build_delta_files = c.delta_files,
          build_delta_bytes = c.delta_bytes,
          published = c.covered, published_at = now()
        from basin_identity_candidates c
        where s.project_id = ${projectId} and c.project_id = s.project_id
          and c.build_id = ${buildId} and c.stage = 'catchup'
          and c.pending_batch = 0 and c.claimed = c.batch
          and c.worker = ${worker}
          and s.published = ${pointer.published}
          and s.build_id is not distinct from ${pointer.buildId}
          and s.build_batch = ${pointer.batch}
          and s.build_claimed = ${pointer.claimed}
          and s.pending_id is null
          and c.covered >= s.published
          and (c.batch > 0 or s.head <= c.capture)
          and exists (select 1 from projects p
            where p.id = s.project_id and p.deleting_at is null)
        returning s.published::text as published
      `;
      const [swapped] = rows;
      const won = rows.length === 1 && swapped !== undefined;
      if (won && pointer.buildId !== null) {
        yield* sql`
          insert into basin_identity_builds (project_id, build_id, state, retired_at)
          values (${projectId}, ${pointer.buildId}, 'retired', now())
          on conflict (project_id, build_id) do update set state = 'retired',
            retired_at = now()
        `;
      }
      if (won) {
        yield* sql`
          update basin_identity_builds set state = 'active'
          where project_id = ${projectId} and build_id = ${buildId}
        `;
        yield* sql`
          delete from basin_identity_candidates
          where project_id = ${projectId} and build_id = ${buildId}
        `;
      }
      return won ? Number(swapped.published) : undefined;
    }),
  );

export const IdentityCandidatesPg = Layer.effect(
  IdentityCandidates,
  Effect.map(Sql, (sql) =>
    IdentityCandidates.of({
      read: (projectId) =>
        Effect.map(
          sql<CandidateText>`
            select build_id as "buildId", capture::text as capture, stage, resume_after as "resumeAfter", catchup_target::text as "catchupTarget",
              base_rows::text as "baseRows", base_checksum::text as "baseChecksum",
              batch, claimed, rows::text as rows, checksum::text as checksum,
              covered::text as covered, delta_files as "deltaFiles",
              delta_bytes::text as "deltaBytes", pending_batch as "pendingBatch",
              pending_rows::text as "pendingRows",
              pending_checksum::text as "pendingChecksum",
              pending_aliases::text as "pendingAliases",
              pending_covered::text as "pendingCovered",
              pending_files as "pendingFiles", pending_bytes::text as "pendingBytes",
              coalesce((extract(epoch from now() - pending_at) * 1000)::bigint, 0)::text as "pendingAgeMs",
              losses, worker, coalesce(worker_until > now(), false) as "workerLive",
              coalesce(lease_until > now(), false) as leased,
              lease_from is not null as "leaseTaken"
            from basin_identity_candidates where project_id = ${projectId}
          `,
          ([row]) => (row === undefined ? undefined : candidateFrom(row)),
        ),
      start: ({ projectId, buildId, worker }, workerMs) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql`
              insert into basin_identity_candidates (project_id, build_id, capture,
                covered, stage, worker, worker_until)
              select ${projectId}, ${buildId}, s.head, s.head, 'writing', ${worker},
                now() + ${interval(workerMs)}::interval
              from basin_identity_state s join projects p on p.id = s.project_id
              where s.project_id = ${projectId} and p.deleting_at is null
              on conflict (project_id) do nothing
              returning 1
            `;
            if (rows.length === 1) {
              yield* sql`
                insert into basin_identity_builds (project_id, build_id, state)
                values (${projectId}, ${buildId}, 'candidate')
              `;
            }
            return rows.length === 1;
          }),
        ),
      takeWorker: ({ projectId, buildId, worker }, workerMs) =>
        Effect.map(
          sql`
            update basin_identity_candidates set worker = ${worker},
              worker_until = now() + ${interval(workerMs)}::interval
            where project_id = ${projectId} and build_id = ${buildId}
              and (worker is null or worker = ${worker} or worker_until <= now())
            returning 1
          `,
          (rows) => rows.length === 1,
        ),
      endWorker: (projectId, worker) =>
        Effect.asVoid(sql`
          update basin_identity_candidates set worker_until = now()
          where project_id = ${projectId} and worker = ${worker}
        `),
      takeLease: ({ projectId, buildId }, { ms, maxMs }) =>
        Effect.asVoid(sql`
          update basin_identity_candidates set lease_from = coalesce(lease_from, now()),
            lease_until = least(now() + ${interval(ms)}::interval,
              coalesce(lease_from, now()) + ${interval(maxMs)}::interval)
          where project_id = ${projectId} and build_id = ${buildId}
        `),
      abandon: ({ projectId, buildId }) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              delete from basin_identity_candidates
              where project_id = ${projectId} and build_id = ${buildId}
            `;
            yield* sql`
              insert into basin_identity_builds (project_id, build_id, state, retired_at)
              values (${projectId}, ${buildId}, 'retired', now())
              on conflict (project_id, build_id) do update set state = 'retired',
                retired_at = coalesce(basin_identity_builds.retired_at, now())
              where basin_identity_builds.state <> 'collected'
            `;
          }),
        ),
      resumeBase: ({ projectId, buildId, worker }, after) =>
        Effect.map(
          sql`update basin_identity_candidates set resume_after = null
            where project_id = ${projectId} and build_id = ${buildId} and worker = ${worker}
            and stage = 'writing' and resume_after = ${after} returning 1`,
          (rows) => rows.length === 1,
        ),
      saveBase: ({ projectId, buildId, worker }, after, totals) =>
        Effect.map(
          sql`update basin_identity_candidates set
            resume_after = ${after}, base_rows = ${totals.rows},
            base_checksum = ${totals.checksum}, pending_aliases = ${totals.aliases}
            where project_id = ${projectId} and build_id = ${buildId}
              and stage = 'writing' and worker = ${worker} returning 1`,
          (rows) => rows.length === 1,
        ),
      recordBase: ({ projectId, buildId, worker }, totals) =>
        Effect.map(
          sql`
            update basin_identity_candidates set stage = 'base',
              catchup_target = (select head from basin_identity_state where project_id = ${projectId}),
              base_rows = ${totals.rows}, base_checksum = ${totals.checksum},
              rows = ${totals.rows}, checksum = ${totals.checksum},
              pending_aliases = ${totals.aliases}, pending_at = now()
            where project_id = ${projectId} and build_id = ${buildId}
              and stage = 'writing' and worker = ${worker}
            returning 1
          `,
          (rows) => rows.length === 1,
        ),
      baseVerified: ({ projectId, buildId }) =>
        Effect.asVoid(sql`
          update basin_identity_candidates set stage = 'catchup',
            pending_aliases = 0, pending_at = null
          where project_id = ${projectId} and build_id = ${buildId} and stage = 'base'
        `),
      claimCatchup: ({ projectId, buildId, worker }, batch) =>
        Effect.map(
          sql`
            update basin_identity_candidates set claimed = ${batch}
            where project_id = ${projectId} and build_id = ${buildId}
              and claimed = ${batch - 1} and pending_batch = 0 and worker = ${worker}
            returning 1
          `,
          (rows) => rows.length === 1,
        ),
      recordCatchup: ({ projectId, buildId }, written) =>
        Effect.asVoid(sql`
          update basin_identity_candidates set pending_batch = ${written.batch},
            pending_rows = ${written.rows}, pending_checksum = ${written.checksum},
            pending_aliases = ${written.aliases}, pending_covered = ${written.covered},
            pending_files = ${written.files}, pending_bytes = ${written.bytes}, pending_at = now()
          where project_id = ${projectId} and build_id = ${buildId} and claimed = ${written.batch}
        `),
      catchupVerified: ({ projectId, buildId }, pendingBatch) =>
        Effect.asVoid(sql`
          update basin_identity_candidates set batch = pending_batch,
            rows = rows + pending_rows, checksum = checksum + pending_checksum,
            covered = pending_covered, delta_files = delta_files + pending_files,
            delta_bytes = delta_bytes + pending_bytes, pending_batch = 0,
            pending_rows = 0, pending_checksum = 0, pending_aliases = 0,
            pending_covered = 0, pending_files = 0, pending_bytes = 0,
            pending_at = null
          where project_id = ${projectId} and build_id = ${buildId}
            and pending_batch = ${pendingBatch}
        `),
      swap: (key, pointer) => swap(sql, key, pointer),
      countLoss: ({ projectId, buildId }) =>
        Effect.asVoid(sql`
          update basin_identity_candidates set losses = losses + 1
          where project_id = ${projectId} and build_id = ${buildId}
        `),
    }),
  ),
);
