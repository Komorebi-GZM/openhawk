import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";

import { ageMs, D1, fromNow, readRows } from "../db/d1.ts";
import { now } from "../db/tables/sqlite/time.ts";
import type { Pointer } from "./identity-builds.ts";
import { Candidate, IdentityCandidates } from "./identity-candidates.ts";
import type { CandidateKey, WorkerKey } from "./identity-candidates.ts";

const CandidateRow = Schema.Struct({
  ...Candidate.fields,
  workerLive: Schema.BooleanFromBit,
  leased: Schema.BooleanFromBit,
  leaseTaken: Schema.BooleanFromBit,
});

const decodePublished = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ published: Schema.Finite })),
);

const own = ({ projectId, buildId }: CandidateKey) =>
  sql`project_id = ${projectId} and build_id = ${buildId}`;

const swapStatements = (key: WorkerKey, pointer: Pointer) => {
  const { projectId, buildId, worker } = key;
  const swapped = sql`exists (select 1 from basin_identity_state s
    where s.project_id = ${projectId} and s.build_id = ${buildId})`;
  return [
    sql`update basin_identity_state set build_id = c.build_id,
        build_batch = c.batch, build_claimed = c.batch, build_rows = c.rows,
        build_checksum = c.checksum, build_base_rows = c.base_rows,
        build_base_checksum = c.base_checksum, build_base_at = ${now},
        build_delta_files = c.delta_files, build_delta_bytes = c.delta_bytes,
        published = c.covered, published_at = ${now}
      from basin_identity_candidates c
      where basin_identity_state.project_id = ${projectId}
        and c.project_id = ${projectId} and c.build_id = ${buildId}
        and c.stage = 'catchup' and c.pending_batch = 0
        and c.claimed = c.batch and c.worker = ${worker}
        and basin_identity_state.published = ${pointer.published}
        and basin_identity_state.build_id is ${pointer.buildId}
        and basin_identity_state.build_batch = ${pointer.batch}
        and basin_identity_state.build_claimed = ${pointer.claimed}
        and basin_identity_state.pending_id is null
        and c.covered >= basin_identity_state.published
        and (c.batch > 0 or basin_identity_state.head <= c.capture)
        and exists (select 1 from projects p
          where p.id = ${projectId} and p.deleting_at is null)
      returning published`,
    sql`insert into basin_identity_builds (project_id, build_id, state, retired_at)
      select ${projectId}, ${pointer.buildId}, 'retired', ${now}
      where ${pointer.buildId} is not null and ${swapped}
      on conflict (project_id, build_id) do update
        set state = 'retired', retired_at = excluded.retired_at`,
    sql`update basin_identity_builds set state = 'active'
      where ${own(key)} and ${swapped}`,
    sql`delete from basin_identity_candidates where ${own(key)} and ${swapped}`,
  ];
};

export const IdentityCandidatesD1 = Layer.effect(
  IdentityCandidates,
  Effect.map(D1, ({ batch }) => {
    const update = (key: CandidateKey, change: SQL, condition?: SQL) =>
      Effect.map(
        batch([
          sql`update basin_identity_candidates set ${change}
            where ${own(key)} ${condition === undefined ? sql`` : sql`and ${condition}`}
            returning 1 as changed`,
        ]),
        ([rows = []]) => rows.length === 1,
      );
    return IdentityCandidates.of({
      read: (projectId) =>
        Effect.map(
          readRows(
            batch,
            CandidateRow,
            sql`select build_id as "buildId", capture, stage,
                resume_after as "resumeAfter", catchup_target as "catchupTarget",
                base_rows as "baseRows", base_checksum as "baseChecksum",
                batch, claimed, rows, checksum, covered,
                delta_files as "deltaFiles", delta_bytes as "deltaBytes",
                pending_batch as "pendingBatch", pending_rows as "pendingRows",
                pending_checksum as "pendingChecksum",
                pending_aliases as "pendingAliases",
                pending_covered as "pendingCovered",
                pending_files as "pendingFiles", pending_bytes as "pendingBytes",
                coalesce(${ageMs(sql`pending_at`)}, 0) as "pendingAgeMs",
                losses, worker,
                coalesce(worker_until > ${now}, 0) as "workerLive",
                coalesce(lease_until > ${now}, 0) as leased,
                lease_from is not null as "leaseTaken"
              from basin_identity_candidates where project_id = ${projectId}`,
          ),
          ([row]) => row,
        ),
      start: (key, workerMs) =>
        Effect.map(
          batch([
            sql`insert into basin_identity_candidates (project_id, build_id,
                capture, covered, stage, worker, worker_until)
              select ${key.projectId}, ${key.buildId}, s.head, s.head, 'writing',
                ${key.worker}, ${fromNow(workerMs)}
              from basin_identity_state s join projects p on p.id = s.project_id
              where s.project_id = ${key.projectId} and p.deleting_at is null
              on conflict (project_id) do nothing
              returning 1 as started`,
            sql`insert into basin_identity_builds (project_id, build_id, state)
              select project_id, build_id, 'candidate'
              from basin_identity_candidates where ${own(key)}`,
          ]),
          ([rows = []]) => rows.length === 1,
        ),
      takeWorker: (key, workerMs) =>
        update(
          key,
          sql`worker = ${key.worker}, worker_until = ${fromNow(workerMs)}`,
          sql`(worker is null or worker = ${key.worker} or worker_until <= ${now})`,
        ),
      endWorker: (projectId, worker) =>
        Effect.asVoid(
          batch([
            sql`update basin_identity_candidates set worker_until = ${now}
              where project_id = ${projectId} and worker = ${worker}`,
          ]),
        ),
      takeLease: (key, { ms, maxMs }) =>
        Effect.asVoid(
          update(
            key,
            sql`lease_from = coalesce(lease_from, ${now}),
              lease_until = min(${fromNow(ms)}, coalesce(
                strftime('%Y-%m-%dT%H:%M:%fZ', lease_from,
                  ${`${(maxMs / 1000).toFixed(3)} seconds`}),
                ${fromNow(maxMs)}))`,
          ),
        ),
      abandon: (key) =>
        Effect.asVoid(
          batch([
            sql`delete from basin_identity_candidates where ${own(key)}`,
            sql`insert into basin_identity_builds (project_id, build_id, state, retired_at)
              values (${key.projectId}, ${key.buildId}, 'retired', ${now})
              on conflict (project_id, build_id) do update set state = 'retired',
                retired_at = coalesce(basin_identity_builds.retired_at, excluded.retired_at)
              where basin_identity_builds.state <> 'collected'`,
          ]),
        ),
      resumeBase: (key, after) =>
        update(
          key,
          sql`resume_after = null`,
          sql`worker = ${key.worker} and stage = 'writing'
            and resume_after = ${after}`,
        ),
      saveBase: (key, after, totals) =>
        update(
          key,
          sql`resume_after = ${after}, base_rows = ${totals.rows},
            base_checksum = ${totals.checksum},
            pending_aliases = ${totals.aliases}`,
          sql`stage = 'writing' and worker = ${key.worker}`,
        ),
      recordBase: (key, totals) =>
        update(
          key,
          sql`stage = 'base',
            catchup_target = (select head from basin_identity_state
              where project_id = ${key.projectId}),
            base_rows = ${totals.rows}, base_checksum = ${totals.checksum},
            rows = ${totals.rows}, checksum = ${totals.checksum},
            pending_aliases = ${totals.aliases}, pending_at = ${now}`,
          sql`stage = 'writing' and worker = ${key.worker}`,
        ),
      baseVerified: (key) =>
        Effect.asVoid(
          update(
            key,
            sql`stage = 'catchup', pending_aliases = 0, pending_at = null`,
            sql`stage = 'base'`,
          ),
        ),
      claimCatchup: (key, next) =>
        update(
          key,
          sql`claimed = ${next}`,
          sql`claimed = ${next - 1} and pending_batch = 0
            and worker = ${key.worker}`,
        ),
      recordCatchup: (key, written) =>
        Effect.asVoid(
          update(
            key,
            sql`pending_batch = ${written.batch}, pending_rows = ${written.rows},
              pending_checksum = ${written.checksum},
              pending_aliases = ${written.aliases},
              pending_covered = ${written.covered},
              pending_files = ${written.files}, pending_bytes = ${written.bytes},
              pending_at = ${now}`,
            sql`claimed = ${written.batch}`,
          ),
        ),
      catchupVerified: (key, pendingBatch) =>
        Effect.asVoid(
          update(
            key,
            sql`batch = pending_batch, rows = rows + pending_rows,
              checksum = checksum + pending_checksum, covered = pending_covered,
              delta_files = delta_files + pending_files,
              delta_bytes = delta_bytes + pending_bytes, pending_batch = 0,
              pending_rows = 0, pending_checksum = 0, pending_aliases = 0,
              pending_covered = 0, pending_files = 0, pending_bytes = 0,
              pending_at = null`,
            sql`pending_batch = ${pendingBatch}`,
          ),
        ),
      swap: (key, pointer) =>
        Effect.gen(function* () {
          const [rows] = yield* batch(swapStatements(key, pointer));
          const [swapped] = yield* decodePublished(rows);
          return swapped?.published;
        }),
      countLoss: (key) => Effect.asVoid(update(key, sql`losses = losses + 1`)),
    });
  }),
);
