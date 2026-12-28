import { Effect, Layer } from "effect";

import { Sql } from "../db/pg.ts";
import { LakeScope } from "./lake-scope.ts";
import type { Fence, KeyFacts } from "./lake-scope.ts";

export const LakeScopePg = Layer.effect(
  LakeScope,
  Effect.map(Sql, (sql) =>
    LakeScope.of({
      policy: (projectId) => sql<Fence>`
        select null::text as distinct_id, p.uuid::text as incarnation, p.event_retention_days as days,
          null::text as cutoff,
          to_char(r.expired_before at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expired,
          to_char(greatest(r.expired_before, now() - make_interval(days => p.event_retention_days))
            at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as floor
        from projects p
        left join basin_retention r on r.project_id=p.id
        where p.id=${projectId} and p.deleting_at is null and r.deleted_at is null`,
      fences: (projectId, limit) => sql<Fence>`
        select e.distinct_id, p.uuid::text as incarnation, p.event_retention_days as days,
          to_char(e.cutoff_received_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cutoff,
          to_char(r.expired_before at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expired,
          to_char(greatest(r.expired_before, now() - make_interval(days => p.event_retention_days))
            at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as floor
        from projects p
        left join basin_retention r on r.project_id=p.id
        left join basin_erasure e on e.project_id=p.id and e.cutoff_received_at is not null
        where p.id=${projectId} and p.deleting_at is null and r.deleted_at is null
        order by e.distinct_id limit ${limit}`,
      keyFacts: (projectId) =>
        Effect.map(
          sql<KeyFacts>`
            select p.uuid::text as incarnation, p.event_retention_days as days,
              r.expired_before::text as expired, r.deleted_at::text as "retentionDeleted",
              to_char(date_trunc('day', greatest(r.expired_before, now() - make_interval(days => p.event_retention_days)) at time zone 'UTC') + interval '1 day', 'YYYY-MM-DD') as "floorDay",
              s.head::text as head, s.erasure_epoch::text as "erasureEpoch",
              s.published::text as published, s.build_id::text as "buildId",
              (select count(*)::text || ':' || coalesce(max(cutoff_received_at)::text, '')
                from basin_erasure where project_id = p.id and cutoff_received_at is not null) as fences,
              (select count(*)::text || ':' || coalesce(sum(extract(epoch from hide_after))::text, '')
                from basin_hidden_receipts where project_id = p.id) as "hiddenCopies"
            from projects p
            left join basin_retention r on r.project_id = p.id
            left join basin_identity_state s on s.project_id = p.id
            where p.id = ${projectId} and p.deleting_at is null`,
          ([row]) => row,
        ),
    }),
  ),
);
