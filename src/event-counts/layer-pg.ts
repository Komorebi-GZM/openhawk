import { Effect, Layer, Schema } from "effect";

import { Sql } from "../db/pg.ts";
import {
  COUNT_TIMEOUT_MS,
  CountRow,
  EventCounts,
  TOP_EVENTS,
} from "./event-counts.ts";
import type { Counted, CountRequest, EventCountsBy } from "./event-counts.ts";
import { onClock } from "./layer-pg-clock.ts";

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(CountRow));

const countsBy = (
  sql: Sql,
  by: EventCountsBy,
  { projectId, since, until, event, clock }: CountRequest,
) => {
  const before =
    until === undefined ? sql`` : sql`and hour < ${until}::timestamptz`;
  const ofEvent = event === undefined ? sql`` : sql`and event = ${event}`;
  const counted = sql`
    select hour, event, count from event_counts
    where project_id = ${projectId} and hour >= ${since}::timestamptz ${before} ${ofEvent}
  `;
  if (by === "day") {
    return sql`
      select to_char((${onClock(sql, sql`hour`, clock)}) at time zone 'UTC', 'YYYY-MM-DD') as key,
        sum(count)::float8 as count
      from (${counted}) as counted
      group by 1 having sum(count) <> 0 order by 1
    `;
  }
  if (by === "event") {
    return sql`
      select event as key, sum(count)::float8 as count
      from (${counted}) as counted
      group by 1 having sum(count) <> 0 order by 2 desc, 1 limit ${TOP_EVENTS}
    `;
  }
  return sql`
    select 'total' as key, coalesce(sum(count), 0)::float8 as count
    from (${counted}) as counted
  `;
};

export const EventCountsPg = Layer.effect(
  EventCounts,
  Effect.map(Sql, (sql) =>
    EventCounts.of({
      since: (by, request) =>
        Effect.gen(function* () {
          const { projectId, since } = request;
          yield* sql.unsafe(
            `set local statement_timeout = '${COUNT_TIMEOUT_MS}ms'`,
          );
          const [active] =
            yield* sql`select id from projects where id=${projectId} and deleting_at is null for share`;
          if (!active) {
            return { _tag: "ProjectUnavailable" } satisfies Counted;
          }
          const [state] = yield* sql<{ eligible: boolean }>`
            select greatest(r.expired_before, now() - make_interval(days => p.event_retention_days)) <= ${since}::timestamptz
              and r.deleted_at is null and not exists (
                select 1 from basin_erasure e where e.project_id=p.id and e.cutoff_received_at is not null
              ) as eligible from projects p left join basin_retention r on r.project_id=p.id
              where p.id=${projectId}`;
          if (!state) {
            return { _tag: "ProjectUnavailable" } satisfies Counted;
          }
          return state.eligible
            ? ({
                _tag: "Counted",
                rows: yield* decodeRows(yield* countsBy(sql, by, request)),
              } satisfies Counted)
            : ({ _tag: "Erased" } satisfies Counted);
        }),
      inRange: (projectId, range) => {
        const lower = range.lower ?? null;
        const upper = range.upper ?? null;
        return Effect.map(
          sql<{ events: number }>`
            select coalesce(sum(c.count), 0)::float8 as events from event_counts c join projects p on p.id = c.project_id
              where c.project_id = ${projectId}
                and c.hour >= greatest(date_trunc('day', ${lower}::timestamptz, 'UTC'),
                  date_trunc('day', now() - make_interval(days => p.event_retention_days), 'UTC'))
                and (${upper}::timestamptz is null
                  or c.hour < date_trunc('day', ${upper}::timestamptz, 'UTC') + interval '1 day')`,
          ([row]) => row?.events ?? 0,
        );
      },
    }),
  ),
);
