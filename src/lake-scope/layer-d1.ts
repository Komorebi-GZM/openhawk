import { sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { D1, daysBefore, micros, readRows } from "../db/d1.ts";
import { Fence, KeyFacts, LakeScope } from "./lake-scope.ts";

const oldest = daysBefore(sql`p.event_retention_days`);
const floor = sql`max(coalesce(r.expired_before, ${oldest}), ${oldest})`;

const policyColumns = sql`
  p.uuid as incarnation, p.event_retention_days as days,
  ${micros(sql`r.expired_before`)} as expired, ${micros(floor)} as floor`;

export const LakeScopeD1 = Layer.effect(
  LakeScope,
  Effect.map(D1, ({ batch }) =>
    LakeScope.of({
      policy: (projectId) =>
        readRows(
          batch,
          Fence,
          sql`select null as distinct_id, null as cutoff, ${policyColumns}
            from projects p left join basin_retention r on r.project_id = p.id
            where p.id = ${projectId} and p.deleting_at is null
              and r.deleted_at is null`,
        ),
      fences: (projectId, limit) =>
        readRows(
          batch,
          Fence,
          sql`select e.distinct_id, ${micros(sql`e.cutoff_received_at`)} as cutoff,
              ${policyColumns}
            from projects p left join basin_retention r on r.project_id = p.id
            left join basin_erasure e
              on e.project_id = p.id and e.cutoff_received_at is not null
            where p.id = ${projectId} and p.deleting_at is null
              and r.deleted_at is null
            order by e.distinct_id limit ${limit}`,
        ),
      keyFacts: (projectId) =>
        Effect.map(
          readRows(
            batch,
            KeyFacts,
            sql`select p.uuid as incarnation, p.event_retention_days as days,
                r.expired_before as expired, r.deleted_at as "retentionDeleted",
                date(${floor}, '+1 day') as "floorDay",
                cast(s.head as text) as head,
                cast(s.erasure_epoch as text) as "erasureEpoch",
                cast(s.published as text) as published, s.build_id as "buildId",
                (select count(*) || ':' || coalesce(max(cutoff_received_at), '')
                  from basin_erasure where project_id = p.id
                    and cutoff_received_at is not null) as fences,
                (select count(*) || ':' || coalesce(sum(cast(round(unixepoch(hide_after, 'subsec') * 1000) as integer)), '')
                  from basin_hidden_receipts where project_id = p.id) as "hiddenCopies"
              from projects p
              left join basin_retention r on r.project_id = p.id
              left join basin_identity_state s on s.project_id = p.id
              where p.id = ${projectId} and p.deleting_at is null`,
          ),
          ([row]) => row,
        ),
    }),
  ),
);
