import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  ask,
  OTHER_PROJECT_KEY,
  OWNER_KEY,
  query,
  READ_KEY,
  resetDashboards,
} from "../testing/dashboards.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";

const WAIT_TIMEOUT_MS = 20_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-07T00:30:00Z");
const hoursAgo = (hours: number) =>
  new Date(Math.floor(NOW / HOUR) * HOUR - hours * HOUR).toISOString();

const startingAt = (live: Clock.Clock, millis: number): Clock.Clock => {
  const ahead = millis - live.currentTimeMillisUnsafe();
  const now = () => live.currentTimeMillisUnsafe() + ahead;
  const nanos = () => BigInt(now()) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) => live.sleep(duration),
  };
};

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* resetDashboards();
    yield* query("truncate basin_erasure, basin_retention, event_counts");
    yield* query(`insert into event_counts (project_id, hour, event, count) values
      (1, '${hoursAgo(1)}', '$pageview', 4),
      (1, '${hoursAgo(1)}', 'signup', 2),
      (1, '${hoursAgo(30)}', '$pageview', 4),
      (1, '${hoursAgo(24 * 10)}', 'signup', 1),
      (2, '${hoursAgo(1)}', '$pageview', 100),
      (1, '${hoursAgo(0)}', 'signup', 3)`);
  }).pipe(Effect.provide(adminLayer)),
);

const DISPLAYS = {
  day: { trendsFilter: { display: "ActionsLineGraph" } },
  total: { trendsFilter: { display: "BoldNumber" } },
  event: {
    trendsFilter: { display: "ActionsBarValue" },
    breakdownFilter: {
      breakdown: "event",
      breakdown_type: "event_metadata",
      breakdown_limit: 10,
      breakdown_hide_other_aggregation: true,
    },
  },
};

const trendsQuery = (
  by: keyof typeof DISPLAYS,
  days = 30,
  event: string | null = null,
) => ({
  kind: "TrendsQuery",
  series: [{ kind: "EventsNode", event }],
  dateRange: { date_from: `-${days}d` },
  interval: "day",
  modifiers: { convertToProjectTimezone: false },
  ...DISPLAYS[by],
});

const trends = (asked: unknown, key = OWNER_KEY, project = 1, now = NOW) =>
  Effect.clockWith((live) =>
    ask("query/", {
      method: "POST",
      key,
      project,
      body: { query: asked },
    }).pipe(Effect.provideService(Clock.Clock, startingAt(live, now))),
  );

const NO_NAME = { order: 0, custom_name: null };
const total = (label: string, value: number) => ({
  data: [],
  days: [],
  count: 0,
  aggregated_value: value,
  label,
  ...NO_NAME,
});

const decodeDays = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Tuple([
      Schema.Struct({
        data: Schema.Array(Schema.Finite),
        days: Schema.Array(Schema.String),
      }),
    ]),
    resolved_date_range: Schema.Struct({ date_from: Schema.String }),
  }),
);

const shown = ({ body }: { readonly body: unknown }) => {
  const { results, resolved_date_range } = decodeDays(body);
  const [{ data, days }] = results;
  return {
    from: resolved_date_range.date_from,
    days: days.length,
    last: days.at(-1),
    counted: days.flatMap((day, at) =>
      data[at] === 0 ? [] : [[day, data[at]]],
    ),
  };
};

const inKolkata = query(
  `update projects set settings = settings || '{"timezone": "Asia/Kolkata"}' where id = 1`,
);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })(
  "TrendsQuery through POST /api/projects/{id}/query",
  (it) => {
    it.effect(
      "answers a project's events per day, top events and total from its hourly counts",
      () =>
        Effect.gen(function* test() {
          expect((yield* trends(trendsQuery("day", 7))).body).toMatchObject({
            results: [
              {
                data: [0, 0, 0, 0, 0, 4, 6, 3],
                labels: [
                  "30-Nov-2026",
                  "1-Dec-2026",
                  "2-Dec-2026",
                  "3-Dec-2026",
                  "4-Dec-2026",
                  "5-Dec-2026",
                  "6-Dec-2026",
                  "7-Dec-2026",
                ],
                days: [
                  "2026-11-30",
                  "2026-12-01",
                  "2026-12-02",
                  "2026-12-03",
                  "2026-12-04",
                  "2026-12-05",
                  "2026-12-06",
                  "2026-12-07",
                ],
                count: 13,
                label: "All events",
                ...NO_NAME,
              },
            ],
            resolved_date_range: { date_from: "2026-11-30T00:00:00.000Z" },
          });
          expect((yield* trends(trendsQuery("event"))).body).toMatchObject({
            results: [
              { ...total("$pageview", 8), breakdown_value: "$pageview" },
              { ...total("signup", 6), breakdown_value: "signup" },
            ],
          });
          expect(
            (yield* trends(trendsQuery("total", 7, "signup"))).body,
          ).toMatchObject({ results: [total("signup", 5)] });
        }),
    );

    it.effect(
      "counts days in the project's timezone, across a clock change, unless asked for UTC",
      () =>
        Effect.gen(function* test() {
          yield* query(
            `update projects set settings = settings || '{"timezone": "America/New_York"}' where id = 1`,
          );
          yield* query("delete from event_counts where project_id = 1");
          yield* query(`insert into event_counts (project_id, hour, event, count) values
            (1, '2026-11-01T03:00:00Z', 'visit', 1),
            (1, '2026-11-01T04:00:00Z', 'visit', 2),
            (1, '2026-11-02T04:00:00Z', 'visit', 4),
            (1, '2026-11-02T05:00:00Z', 'visit', 8),
            (1, '2026-12-07T00:00:00Z', 'visit', 16)`);
          const { modifiers, ...local } = trendsQuery("day", 60);
          const inNewYork = {
            from: "2026-10-07T00:00:00.000-04:00",
            days: 61,
            last: "2026-12-06",
            counted: [
              ["2026-10-31", 1],
              ["2026-11-01", 6],
              ["2026-11-02", 8],
              ["2026-12-06", 16],
            ],
          };
          expect(shown(yield* trends(local))).toEqual(inNewYork);
          expect(
            shown(
              yield* trends({
                ...local,
                modifiers: { convertToProjectTimezone: true },
              }),
            ),
          ).toEqual(inNewYork);
          expect(shown(yield* trends({ ...local, modifiers }))).toEqual({
            from: "2026-10-08T00:00:00.000Z",
            days: 61,
            last: "2026-12-07",
            counted: [
              ["2026-11-01", 3],
              ["2026-11-02", 12],
              ["2026-12-07", 16],
            ],
          });
        }),
    );

    it.effect("starts a half-hour timezone's days on its own hour", () =>
      Effect.gen(function* test() {
        yield* inKolkata;
        const { modifiers: _utc, ...local } = trendsQuery("day", 7);
        const answer = yield* withIssueArchive(
          trends(local, OWNER_KEY, 1, Date.parse("2026-12-15T18:40:00Z")),
          (sql) => dataFusionForSqlite(hawkqlSyntax(sql)),
        );
        expect(shown(answer)).toEqual({
          from: "2026-12-09T00:00:00.000+05:30",
          days: 8,
          last: "2026-12-16",
          counted: [],
        });
      }),
    );

    it.effect(
      "refuses stale totals after erasure when Basin is unavailable",
      () =>
        Effect.gen(function* test() {
          yield* query(
            "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1,'alice',now())",
          );
          expect((yield* trends(trendsQuery("total"))).status).toBe(503);
        }),
    );

    it.effect("needs query:read on the project", () =>
      Effect.gen(function* test() {
        const perDay = trendsQuery("day");
        expect((yield* trends(perDay, READ_KEY)).status).toBe(403);
        expect((yield* trends(perDay, OTHER_PROJECT_KEY)).status).toBe(403);
      }),
    );

    it.effect("counts every event when the series names none", () =>
      Effect.gen(function* () {
        const perDay = trendsQuery("day");
        const named = shown(yield* trends(perDay));
        expect(
          shown(yield* trends({ ...perDay, series: [{ kind: "EventsNode" }] })),
        ).toEqual(named);
      }),
    );

    it.effect("refuses what it can't answer, instead of ignoring it", () =>
      Effect.gen(function* test() {
        const perDay = trendsQuery("day");
        for (const unsupported of [
          { ...perDay, kind: "FunnelsQuery" },
          { ...perDay, compareFilter: { compare: true } },
          {
            ...perDay,
            series: [{ kind: "EventsNode", event: null, math: "dau" }],
          },
          { ...perDay, series: [...perDay.series, ...perDay.series] },
          { ...perDay, interval: "week" },
          { ...perDay, dateRange: { ...perDay.dateRange, date_from: "-0d" } },
          { ...perDay, dateRange: { ...perDay.dateRange, date_from: "-366d" } },
          { ...perDay, modifiers: { useMaterializedViews: true } },
          { ...perDay, ...DISPLAYS.event, breakdownFilter: undefined },
          { ...trendsQuery("event"), ...DISPLAYS.total },
        ]) {
          expect(
            (yield* trends(unsupported)).status,
            JSON.stringify(unsupported),
          ).toBe(400);
        }
      }),
    );

    it.effect("refuses an event name no literal can carry as a 400", () =>
      Effect.gen(function* test() {
        const refused = yield* trends(trendsQuery("total", 7, "a\0b"));
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({
          code: "invalid_input",
          attr: "event",
        });
        expect(
          (yield* trends(trendsQuery("total", 7, String.raw`a\b`))).status,
        ).toBe(200);
      }),
    );

    it.effect(
      "share the SQL query slots, wait for one, and refuse when none frees up",
      () =>
        Effect.gen(function* test() {
          const sql = yield* PgClient.PgClient;
          const taken = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* holdEverySlot() {
                yield* sql`select pg_advisory_xact_lock(hashtext('openhawk-sql-slots'), slot) from generate_series(0, 3) as slot`;
                yield* Deferred.done(taken, Exit.void);
                yield* Deferred.await(release);
              }),
            ),
          );
          yield* Deferred.await(taken);
          const busy = yield* trends(trendsQuery("total"));
          const waiting = yield* Effect.forkChild(trends(trendsQuery("total")));
          yield* Effect.sleep("1 seconds");
          yield* Deferred.done(release, Exit.void);
          yield* Fiber.join(holder);
          expect((yield* Fiber.join(waiting)).status).toBe(200);
          expect(busy).toEqual({
            status: 429,
            body: {
              type: "throttled_error",
              code: "throttled",
              detail: "Too many SQL queries are running.",
              attr: null,
            },
          });
        }),
      WAIT_TIMEOUT_MS,
    );

    it.effect(
      "takes one of the project's slots, so a busy project leaves the last slot to others",
      () =>
        Effect.gen(function* test() {
          const sql = yield* PgClient.PgClient;
          const taken = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* holdThreeQueries() {
                yield* sql`select pg_advisory_xact_lock(hashtext('openhawk-sql-project-slots:1'), slot) from generate_series(0, 2) as slot`;
                yield* sql`select pg_advisory_xact_lock(hashtext('openhawk-sql-slots'), slot) from generate_series(0, 2) as slot`;
                yield* Deferred.done(taken, Exit.void);
                yield* Deferred.await(release);
              }),
            ),
          );
          yield* Deferred.await(taken);
          const busy = yield* trends(trendsQuery("total"));
          const other = yield* trends(
            trendsQuery("total"),
            OTHER_PROJECT_KEY,
            2,
          );
          yield* Deferred.done(release, Exit.void);
          yield* Fiber.join(holder);
          expect(busy).toEqual({
            status: 429,
            body: {
              type: "throttled_error",
              code: "throttled",
              detail: "Too many SQL queries are running for this project.",
              attr: null,
            },
          });
          expect(other.status).toBe(200);
        }),
      WAIT_TIMEOUT_MS,
    );
  },
);
