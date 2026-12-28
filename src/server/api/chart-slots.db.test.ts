import { expect } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { HttpClient } from "effect/http";

import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import {
  call,
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../testing/databases.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { signedIn } from "../testing/users.ts";

const KEY = "phx_chart_slots";
const TEST_TIMEOUT_MS = 40_000;
const replays = bucketReplayStore(memoryBucket());

const PER_DAY = {
  kind: "TrendsQuery",
  series: [{ kind: "EventsNode", event: null }],
  dateRange: { date_from: "-7d", explicitDate: true },
  interval: "day",
  trendsFilter: { display: "ActionsLineGraph" },
};

const LANES = [
  { from: "dashboard", lane: "app", slots: 6 },
  { from: "key", lane: "api", slots: 3 },
] as const;

const inKolkata = Effect.gen(function* () {
  yield* addProject("phc_a", { settings: { timezone: "Asia/Kolkata" } });
  yield* addKey(KEY);
});

const take = (lane: "api" | "app", slots: number, seconds: number) =>
  dialectSql({
    postgres: `insert into query_slots (project_id, lane, slot, holder, expires_at)
      select 1, '${lane}', slot, gen_random_uuid(), now() + interval '${seconds} seconds'
      from generate_series(0, ${slots - 1}) as slot`,
    d1: `insert into query_slots (project_id, lane, slot, holder, expires_at)
      with recursive taken(slot) as (select 0
        union all select slot + 1 from taken where slot < ${slots - 1})
      select 1, '${lane}', slot, 'other', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '${seconds} seconds')
      from taken`,
  });

const lake = () =>
  issueArchive([], (sql) => dataFusionForSqlite(hawkqlSyntax(sql)));

const perDay = (
  from: "dashboard" | "key",
  archive = lake(),
  deadlineMs?: number,
) =>
  call(
    "/api/projects/1/query/",
    {
      method: "POST",
      headers: from === "key" ? { authorization: `Bearer ${KEY}` } : {},
      body: JSON.stringify({ query: PER_DAY }),
    },
    {
      replays,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      ...(from === "dashboard" ? { user: signedIn("viewer") } : {}),
    },
  ).pipe(Effect.provideService(EventQuery, archiveQuery(archive)));

onEachDatabase("A daily chart in a half-hour timezone", (it) => {
  it.effect.each(LANES)(
    "waits for a query slot when asked from a $from",
    ({ from, lane, slots }) =>
      Effect.gen(function* () {
        yield* inKolkata;
        yield* take(lane, slots, 3);
        const waiting = yield* Effect.forkChild(perDay(from));
        yield* Effect.sleep("1 seconds");
        expect(waiting.pollUnsafe()).toBeUndefined();
        expect((yield* Fiber.join(waiting)).status).toBe(200);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "is refused when no slot frees up",
    () =>
      Effect.gen(function* () {
        yield* inKolkata;
        yield* take("api", 3, 60);
        const refused = yield* perDay("key");
        expect([
          refused.status,
          refused.headers["retry-after"],
          refused.body,
        ]).toEqual([
          429,
          "2",
          {
            type: "throttled_error",
            code: "throttled",
            detail: "Too many SQL queries are running for this project.",
            attr: null,
          },
        ]);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect("stops at the time limit and gives its slot back", () =>
    Effect.gen(function* () {
      yield* inKolkata;
      const archive = {
        ...lake(),
        client: HttpClient.make(() => Effect.never),
      };
      expect(yield* perDay("key", archive, 1000)).toMatchObject({
        status: 504,
        body: { code: "query_timeout" },
      });
      expect(yield* portableSql("select * from query_slots")).toEqual([]);
    }),
  );
});
