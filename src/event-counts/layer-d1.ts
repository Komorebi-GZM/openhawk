import { sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";

import { D1, daysBefore, readRows, within } from "../db/d1.ts";
import {
  COUNT_TIMEOUT_MS,
  CountRow,
  EventCounts,
  TOP_EVENTS,
} from "./event-counts.ts";
import type { Counted, CountRequest, EventCountsBy } from "./event-counts.ts";
import { onClock } from "./layer-d1-clock.ts";

const DAY_MS = 86_400_000;

const StateRow = Schema.Struct({ eligible: Schema.BooleanFromBit });
const TotalRow = Schema.Struct({ events: Schema.Finite });
const decodeState = Schema.decodeUnknownEffect(Schema.Array(StateRow));
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(CountRow));

const stateOf = ({ projectId, since }: CountRequest) => {
  const floor = daysBefore(sql`p.event_retention_days`);
  return sql`
    select max(coalesce(r.expired_before, ${floor}), ${floor}) <= ${since}
      and r.deleted_at is null and not exists (
        select 1 from basin_erasure e
        where e.project_id = p.id and e.cutoff_received_at is not null
      ) as eligible
    from projects p left join basin_retention r on r.project_id = p.id
    where p.id = ${projectId} and p.deleting_at is null`;
};

const countsBy = (
  by: EventCountsBy,
  { projectId, since, until, event, clock }: CountRequest,
) => {
  const counted = sql`from event_counts
    where project_id = ${projectId} and hour >= ${since}
      ${until === undefined ? sql`` : sql`and hour < ${until}`}
      ${event === undefined ? sql`` : sql`and event = ${event}`}`;
  if (by === "day") {
    return sql`select substr(${onClock(sql`hour`, clock)}, 1, 10) as key, sum(count) as count
      ${counted} group by 1 having sum(count) <> 0 order by 1`;
  }
  if (by === "event") {
    return sql`select event as key, sum(count) as count
      ${counted} group by 1 having sum(count) <> 0
      order by 2 desc, 1 limit ${TOP_EVENTS}`;
  }
  return sql`select 'total' as key, coalesce(sum(count), 0) as count ${counted}`;
};

const startOfDay = (ms: number) =>
  `${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`;

export const EventCountsD1 = Layer.effect(
  EventCounts,
  Effect.map(D1, ({ batch }) =>
    EventCounts.of({
      since: (by, request) =>
        Effect.gen(function* () {
          const [states, counts] = yield* batch([
            stateOf(request),
            countsBy(by, request),
          ]).pipe(within(COUNT_TIMEOUT_MS));
          const [state] = yield* decodeState(states);
          if (state === undefined) {
            return { _tag: "ProjectUnavailable" } satisfies Counted;
          }
          return state.eligible
            ? ({
                _tag: "Counted",
                rows: yield* decodeRows(counts),
              } satisfies Counted)
            : ({ _tag: "Erased" } satisfies Counted);
        }),
      inRange: (projectId, { lower, upper }) => {
        const floor = sql`substr(${daysBefore(sql`p.event_retention_days`)}, 1, 10) || 'T00:00:00.000Z'`;
        const from =
          lower === undefined
            ? floor
            : sql`max(${startOfDay(Date.parse(lower))}, ${floor})`;
        const until =
          upper === undefined
            ? sql``
            : sql`and c.hour < ${startOfDay(Date.parse(upper) + DAY_MS)}`;
        return Effect.map(
          readRows(
            batch,
            TotalRow,
            sql`select coalesce(sum(c.count), 0) as events from projects p
                cross join event_counts c on c.project_id = p.id
                where p.id = ${projectId} and c.hour >= ${from} ${until}`,
          ),
          ([row]) => row?.events ?? 0,
        );
      },
    }),
  ),
);
