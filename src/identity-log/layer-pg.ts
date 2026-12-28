import { Effect, Layer } from "effect";

import { Sql } from "../db/pg.ts";
import { aliasKeys, retiredJson } from "../server/storage/person-identity.ts";
import { INLINE_THRESHOLD, IdentityLog, stateOf } from "./identity-log.ts";
import type {
  AliasRow,
  Change,
  DeltaLimits,
  LogDelta,
} from "./identity-log.ts";

interface StateText {
  head: string;
  erasureEpoch: string;
  published: string;
  buildId: string | null;
  buildBatch: number;
  buildRows: string;
  buildChecksum: string;
  buildBaseRows: string;
  buildBaseChecksum: string;
  outbox: string;
}

const stateFrom = (row: StateText) =>
  stateOf({
    head: Number(row.head),
    erasureEpoch: Number(row.erasureEpoch),
    published: Number(row.published),
    buildId: row.buildId,
    buildBatch: row.buildBatch,
    buildRows: Number(row.buildRows),
    buildChecksum: Number(row.buildChecksum),
    buildBaseRows: Number(row.buildBaseRows),
    buildBaseChecksum: Number(row.buildBaseChecksum),
    outbox: Number(row.outbox),
  });

const stateColumns = (sql: Sql, projectId: number) => sql`
  s.head::text as "head", s.erasure_epoch::text as "erasureEpoch",
  s.published::text as "published",
  s.build_batch as "buildBatch",
  s.build_rows::text as "buildRows", s.build_checksum::text as "buildChecksum",
  s.build_base_rows::text as "buildBaseRows", s.build_base_checksum::text as "buildBaseChecksum",
  (select count(*) from (
    select 1 from basin_identity_outbox o where o.project_id = ${projectId}
    limit ${INLINE_THRESHOLD + 1}
  ) c)::text as "outbox"
`;

const aliases = (sql: Sql) => (projectId: number, ids: readonly string[]) =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      const none: AliasRow[] = [];
      return none;
    }
    const keys = new Map(
      (yield* sql<{ distinct_id: string; key: string | null }>`
        ${aliasKeys(sql, projectId, ids)}
      `).map((row) => [row.distinct_id, row.key] as const),
    );
    const erasures = new Map(
      (yield* sql<Omit<AliasRow, "key">>`
        select e.distinct_id as "distinctId",
          e.profile_generation as "generation",
          case when e.profile_generation > 0 then ${retiredJson(sql)} end as "retired",
          to_char(e.cutoff_received_at at time zone 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cutoff"
        from basin_erasure e
        where e.project_id = ${projectId} and e.distinct_id = any(array(
          select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))
      `).map((row) => [row.distinctId, row] as const),
    );
    return ids.map((distinctId): AliasRow => {
      const erasure = erasures.get(distinctId);
      return {
        distinctId,
        key: keys.get(distinctId) ?? null,
        generation: erasure?.generation ?? 0,
        retired: erasure?.retired ?? null,
        cutoff: erasure?.cutoff ?? null,
      };
    });
  });

const delta =
  (sql: Sql) => (projectId: number, published: number, limits: DeltaLimits) =>
    Effect.gen(function* () {
      const tooLarge: LogDelta = { kind: "tooLarge" };
      const changed = yield* sql<{ distinctId: string }>`
        select distinct_id as "distinctId" from basin_identity_outbox
        where project_id = ${projectId} and seq > ${published}
        order by seq limit ${limits.keys + 1}
      `;
      if (changed.length <= limits.keys) {
        const all: LogDelta = {
          kind: "aliases",
          changed: yield* aliases(sql)(
            projectId,
            changed.map((row) => row.distinctId),
          ),
        };
        return all;
      }
      const fences = yield* sql<{ distinct_id: string; cutoff: string }>`
        select e.distinct_id,
          to_char(e.cutoff_received_at at time zone 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cutoff
        from basin_identity_outbox o
        join basin_erasure e
          on e.project_id = o.project_id and e.distinct_id = o.distinct_id
        where o.project_id = ${projectId} and o.seq > ${published}
          and e.cutoff_received_at is not null
        limit ${limits.fences + 1}
      `;
      if (fences.length > limits.fences) {
        return tooLarge;
      }
      const erasedIds = yield* sql<{ distinctId: string }>`
        select o.distinct_id as "distinctId"
        from basin_identity_outbox o
        join basin_erasure e
          on e.project_id = o.project_id and e.distinct_id = o.distinct_id
        where o.project_id = ${projectId} and o.seq > ${published}
          and e.profile_generation > 0
        limit ${limits.fences + 1}
      `;
      if (erasedIds.length > limits.fences) {
        return tooLarge;
      }
      const erased = yield* aliases(sql)(
        projectId,
        erasedIds.map((row) => row.distinctId),
      );
      const [pending] = yield* sql<{ total: string }>`
        select count(*)::text as total from basin_identity_outbox
        where project_id = ${projectId} and seq > ${published}
      `;
      const onlyFences: LogDelta = {
        kind: "fences",
        erased,
        fences,
        pending: Number(pending?.total ?? 0),
      };
      return onlyFences;
    });

const changesOf = (rows: readonly { distinctId: string; seq: string }[]) =>
  rows.map((row): Change => ({ ...row, seq: Number(row.seq) }));

export const IdentityLogPg = Layer.effect(
  IdentityLog,
  Effect.map(Sql, (sql) =>
    IdentityLog.of({
      state: (projectId) =>
        Effect.map(
          sql<StateText>`
            select s.build_id as "buildId", ${stateColumns(sql, projectId)}
            from basin_identity_state s where s.project_id = ${projectId}
          `,
          ([row]) => (row === undefined ? undefined : stateFrom(row)),
        ),
      pin: (projectId, pinId, pinMs) =>
        Effect.map(
          sql<StateText>`
            with s as (
              select * from basin_identity_state
              where project_id = ${projectId} and build_id is not null
            ), pinned as (
              insert into basin_identity_pins (project_id, pin_id, build_id, expires_at)
              select project_id, ${pinId}, build_id,
                now() + ${`${String(pinMs)} milliseconds`}::interval
              from s
              returning build_id
            )
            select pinned.build_id as "buildId", ${stateColumns(sql, projectId)}
            from s join pinned on pinned.build_id = s.build_id
          `,
          ([row]) => (row === undefined ? undefined : stateFrom(row)),
        ),
      release: (projectId, pinId) =>
        Effect.asVoid(sql`
          delete from basin_identity_pins
          where project_id = ${projectId} and pin_id = ${pinId}
        `),
      aliases: aliases(sql),
      delta: delta(sql),
      pageEnd: (projectId, after, limit) =>
        Effect.map(
          sql<{ seq: string }>`
            select seq::text as seq from basin_identity_outbox
            where project_id = ${projectId} and seq > ${after}
            order by basin_identity_outbox.seq offset ${limit - 1} limit 1
          `,
          ([row]) => (row === undefined ? undefined : Number(row.seq)),
        ),
      changesAfter: (projectId, seq, limit) =>
        Effect.map(
          sql<{ distinctId: string; seq: string }>`
            select distinct_id as "distinctId", seq::text as seq
            from basin_identity_outbox
            where project_id = ${projectId} and seq > ${seq}
            order by basin_identity_outbox.seq limit ${limit}
          `,
          changesOf,
        ),
      changesAt: (projectId, seq) =>
        Effect.map(
          sql<{ distinctId: string; seq: string }>`
            select distinct_id as "distinctId", seq::text as seq
            from basin_identity_outbox
            where project_id = ${projectId} and seq = ${seq}
          `,
          changesOf,
        ),
      capturedIds: (projectId, capture, after, limit) =>
        Effect.map(
          sql<{ distinctId: string }>`
            select distinct_id as "distinctId" from basin_identity_outbox
            where project_id = ${projectId} and distinct_id > ${after}
              and seq <= ${capture}
            order by distinct_id limit ${limit}
          `,
          (rows) => rows.map((row) => row.distinctId),
        ),
    }),
  ),
);
