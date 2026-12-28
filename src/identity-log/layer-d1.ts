import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Array, Effect, Layer, Schema } from "effect";

import { D1, fromNow, micros, readRows } from "../db/d1.ts";
import { personKey } from "../persons/layer-d1-identities.ts";
import {
  Change,
  FenceRow,
  INLINE_THRESHOLD,
  IdentityLog,
  StateRow,
  stateOf,
} from "./identity-log.ts";
import type { AliasRow, LogDelta } from "./identity-log.ts";

const IDS_PER_STATEMENT = 200;

const Text = Schema.NullOr(Schema.String);

const StoredAlias = Schema.Struct({
  distinctId: Schema.String,
  key: Text,
  generation: Schema.Finite,
  retiredThrough: Schema.fromJsonString(Schema.Array(Schema.String)),
  retiredKeys: Schema.fromJsonString(Schema.Array(Text)),
  cutoff: Text,
});

const decodeStates = Schema.decodeUnknownEffect(Schema.Array(StateRow));
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(StoredAlias));
const decodeFences = Schema.decodeUnknownEffect(Schema.Array(FenceRow));
const decodePending = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ total: Schema.Finite })]),
);

const decodeAliases = (rows: unknown) =>
  Effect.map(decodeStored(rows), (stored) =>
    stored.map(({ retiredThrough, retiredKeys, ...alias }): AliasRow => ({
      ...alias,
      retired:
        alias.generation === 0
          ? null
          : retiredThrough.map((through, index) => ({
              through: through.replace(/Z$/u, "000Z"),
              key: retiredKeys[index] ?? null,
            })),
    })),
  );

const aliasesOf = (projectId: number, ids: SQL) => sql`
  select i.id as "distinctId",
    ${personKey} as key,
    coalesce(e.profile_generation, 0) as generation,
    coalesce(e.retired_through, '[]') as "retiredThrough",
    coalesce(e.retired_keys, '[]') as "retiredKeys",
    ${micros(sql`e.cutoff_received_at`)} as cutoff
  from (${ids}) i
  left join person_distinct_ids d
    on d.project_id = ${projectId} and d.distinct_id = i.id
  left join persons p on p.id = d.person_id and p.project_id = d.project_id
  left join basin_erasure e
    on e.project_id = ${projectId} and e.distinct_id = i.id
  order by i.position`;

const stateColumns = (projectId: number) => sql`
  s.build_id as "buildId", s.head as head, s.erasure_epoch as "erasureEpoch",
  s.published as published,
  s.build_batch as "buildBatch", s.build_rows as "buildRows",
  s.build_checksum as "buildChecksum", s.build_base_rows as "buildBaseRows",
  s.build_base_checksum as "buildBaseChecksum",
  (select count(*) from (
    select 1 from basin_identity_outbox o where o.project_id = ${projectId}
    limit ${INLINE_THRESHOLD + 1}
  )) as outbox`;

const firstState = (rows: unknown) =>
  Effect.map(decodeStates(rows), ([row]) =>
    row === undefined ? undefined : stateOf(row),
  );

const changesWhere = (projectId: number, condition: SQL) => sql`
  select distinct_id as "distinctId", seq from basin_identity_outbox
  where project_id = ${projectId} and ${condition}`;

export const IdentityLogD1 = Layer.effect(
  IdentityLog,
  Effect.map(D1, ({ batch }) => {
    const one = (statement: SQL) =>
      Effect.map(batch([statement]), ([rows]) => rows);
    return IdentityLog.of({
      state: (projectId) =>
        Effect.flatMap(
          one(sql`select ${stateColumns(projectId)}
            from basin_identity_state s where s.project_id = ${projectId}`),
          firstState,
        ),
      pin: (projectId, pinId, pinMs) =>
        Effect.flatMap(
          batch([
            sql`insert into basin_identity_pins (project_id, pin_id, build_id, expires_at)
              select project_id, ${pinId}, build_id, ${fromNow(pinMs)}
              from basin_identity_state
              where project_id = ${projectId} and build_id is not null`,
            sql`select ${stateColumns(projectId)}
              from basin_identity_state s
              where s.project_id = ${projectId} and s.build_id is not null`,
          ]),
          ([, rows]) => firstState(rows),
        ),
      release: (projectId, pinId) =>
        Effect.asVoid(
          one(sql`delete from basin_identity_pins
            where project_id = ${projectId} and pin_id = ${pinId}`),
        ),
      aliases: (projectId, ids) =>
        Effect.flatMap(
          batch(
            Array.chunksOf(ids, IDS_PER_STATEMENT).map((chunk) =>
              aliasesOf(
                projectId,
                sql`select value as id, key as position
                  from json_each(${JSON.stringify(chunk)})`,
              ),
            ),
          ),
          (pages) => decodeAliases(pages.flat()),
        ),
      delta: (projectId, published, limits) =>
        Effect.gen(function* () {
          const waiting = sql`o.project_id = ${projectId} and o.seq > ${published}`;
          const erasures = sql`from basin_identity_outbox o
            join basin_erasure e
              on e.project_id = o.project_id and e.distinct_id = o.distinct_id
            where ${waiting}`;
          const [changes, fenced, erased, total] = yield* batch([
            aliasesOf(
              projectId,
              sql`select o.distinct_id as id, o.seq as position
                from basin_identity_outbox o where ${waiting}
                order by o.seq limit ${limits.keys + 1}`,
            ),
            sql`select e.distinct_id, ${micros(sql`e.cutoff_received_at`)} as cutoff
              ${erasures} and e.cutoff_received_at is not null
              limit ${limits.fences + 1}`,
            aliasesOf(
              projectId,
              sql`select o.distinct_id as id, o.seq as position
                ${erasures} and e.profile_generation > 0
                limit ${limits.fences + 1}`,
            ),
            sql`select count(*) as total from basin_identity_outbox o
              where ${waiting}`,
          ]);
          const changed = yield* decodeAliases(changes);
          if (changed.length <= limits.keys) {
            const all: LogDelta = { kind: "aliases", changed };
            return all;
          }
          const fences = yield* decodeFences(fenced);
          const retired = yield* decodeAliases(erased);
          if (fences.length > limits.fences || retired.length > limits.fences) {
            const tooLarge: LogDelta = { kind: "tooLarge" };
            return tooLarge;
          }
          const [pending] = yield* decodePending(total);
          const onlyFences: LogDelta = {
            kind: "fences",
            erased: retired,
            fences,
            pending: pending.total,
          };
          return onlyFences;
        }),
      pageEnd: (projectId, after, limit) =>
        Effect.map(
          readRows(
            batch,
            Change,
            sql`${changesWhere(projectId, sql`seq > ${after}`)}
              order by seq limit 1 offset ${limit - 1}`,
          ),
          ([row]) => row?.seq,
        ),
      changesAfter: (projectId, seq, limit) =>
        readRows(
          batch,
          Change,
          sql`${changesWhere(projectId, sql`seq > ${seq}`)}
            order by seq limit ${limit}`,
        ),
      changesAt: (projectId, seq) =>
        readRows(batch, Change, changesWhere(projectId, sql`seq = ${seq}`)),
      capturedIds: (projectId, capture, after, limit) =>
        Effect.map(
          readRows(
            batch,
            Change,
            sql`${changesWhere(
              projectId,
              sql`distinct_id > ${after} and seq <= ${capture}`,
            )} order by distinct_id limit ${limit}`,
          ),
          (rows) => rows.map((row) => row.distinctId),
        ),
    });
  }),
);
