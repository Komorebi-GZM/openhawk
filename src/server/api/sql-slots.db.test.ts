import { expect, layer } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { HttpClient } from "effect/http";

import * as app from "../testing/app.ts";
import {
  dialectSql,
  onEachDatabase,
  portableSql,
  Postgres,
  TestDatabase,
} from "../testing/databases.ts";
import {
  twoProjects,
  ask,
  start,
  reading,
  held,
  statuses,
} from "../testing/held-lake.ts";

const TEST_TIMEOUT_MS = 40_000;

onEachDatabase("SQL query slots", (it) => {
  it.effect(
    "answer every panel of an 8-panel dashboard opened at once, at most 6 reading at a time (PostHog clickhouse/client/limit.py DEFAULT_APP_DASHBOARD_CONCURRENT_QUERIES)",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const panels = yield* start(lake, 8, {
          from: "dashboard",
          event: "held",
        });
        yield* reading(lake, 6);
        yield* Effect.sleep("1500 millis");
        expect(lake.reads.running).toBe(6);
        yield* lake.open;
        expect(yield* statuses(panels)).toEqual(
          Array.from({ length: 8 }, () => 200),
        );
        expect(lake.reads.most).toBe(6);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "keep an API key's queries and dashboards out of each other's slots, and answer 429 with Retry-After once an API query has waited (PostHog get_api_team_rate_limiter)",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const panels = yield* start(lake, 6, {
          from: "dashboard",
          event: "held",
        });
        yield* reading(lake, 6);
        expect(
          (yield* ask(lake, { from: "key", event: "beside" })).status,
        ).toBe(200);
        const script = yield* start(lake, 3, { from: "key", event: "held" });
        yield* reading(lake, 9);
        const refused = yield* ask(lake, { from: "key", event: "extra" });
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
        const [first, ...others] = panels;
        expect(others).toHaveLength(5);
        if (first !== undefined) {
          yield* Fiber.interrupt(first);
        }
        expect(
          (yield* ask(lake, { from: "dashboard", event: "panel" })).status,
        ).toBe(200);
        yield* lake.open;
        expect(yield* statuses([...others, ...script])).toEqual(
          Array.from({ length: 8 }, () => 200),
        );
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "give the slot of a cancelled query to the next one",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const script = yield* start(lake, 3, { from: "key", event: "held" });
        yield* reading(lake, 3);
        const waiting = yield* Effect.forkChild(
          ask(lake, { from: "key", event: "next" }),
        );
        yield* Effect.sleep("1 seconds");
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Effect.forEach(script.slice(0, 1), Fiber.interrupt);
        expect((yield* Fiber.join(waiting)).status).toBe(200);
        yield* lake.open;
        expect(yield* statuses(script.slice(1))).toEqual([200, 200]);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "let a project query while another project has every slot it may take",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const busy = [
          ...(yield* start(lake, 12, { from: "dashboard", event: "held" })),
          ...(yield* start(lake, 3, { from: "key", event: "held" })),
        ];
        yield* reading(lake, 9);
        const others = yield* Effect.all(
          [
            ask(lake, { from: "dashboard", event: "other", project: 2 }),
            ask(lake, { from: "key", event: "other", project: 2 }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.timeout("4 seconds"));
        expect(others).toMatchObject([
          { status: 200, body: { results: [[1]] } },
          { status: 200, body: { results: [[1]] } },
        ]);
        yield* lake.open;
        expect(new Set(yield* statuses(busy))).toEqual(new Set([200]));
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "are leased past the longest a query may run, and never written again while it runs",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const panels = yield* start(lake, 6, {
          from: "dashboard",
          event: "held",
        });
        yield* reading(lake, 6);
        const leases = portableSql(
          "select slot, holder, expires_at from query_slots order by slot",
        );
        const before = yield* leases;
        expect(before).toHaveLength(6);
        expect(
          yield* dialectSql({
            postgres: `select slot from query_slots where expires_at
              between now() + interval '61 seconds' and now() + interval '65 seconds'`,
            d1: `select slot from query_slots where expires_at
              between strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '61 seconds')
                and strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '65 seconds')`,
          }),
        ).toHaveLength(6);
        yield* Effect.sleep("6 seconds");
        expect(yield* leases).toEqual(before);
        yield* lake.open;
        expect(yield* statuses(panels)).toEqual(
          Array.from({ length: 6 }, () => 200),
        );
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "free themselves when their Worker is gone",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        yield* dialectSql({
          postgres: `insert into query_slots (project_id, lane, slot, holder, expires_at)
              select 1, 'api', slot, gen_random_uuid(), now() + interval '2 seconds'
              from generate_series(0, 2) as slot`,
          d1: `insert into query_slots (project_id, lane, slot, holder, expires_at)
              select 1, 'api', value, 'gone', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '2 seconds')
              from json_each('[0,1,2]')`,
        });
        const after = yield* Effect.forkChild(
          ask(lake, { from: "key", event: "after" }),
        );
        yield* Effect.sleep("1 seconds");
        expect(after.pollUnsafe()).toBeUndefined();
        expect((yield* Fiber.join(after)).status).toBe(200);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect("free themselves when a query is refused", () =>
    Effect.gen(function* test() {
      yield* twoProjects;
      const lake = yield* held();
      const archive = {
        ...lake.archive,
        client: HttpClient.make(() => Effect.die("the lake is down")),
      };
      yield* ask({ ...lake, archive }, { from: "key", event: "broken" });
      expect(yield* portableSql("select * from query_slots")).toEqual([]);
    }),
  );
});

layer(
  Layer.unwrap(Effect.map(TestDatabase, (current) => current.layer)).pipe(
    Layer.provideMerge(Postgres),
    Layer.merge(app.testApp),
  ),
  { excludeTestServices: true },
)("SQL query slots on Postgres", (it) => {
  it.effect(
    "leave Postgres connections free while queries read the lake",
    () =>
      Effect.gen(function* test() {
        yield* Effect.flatMap(TestDatabase, ({ empty }) => empty);
        yield* twoProjects;
        const lake = yield* held();
        const panels = yield* start(lake, 6, {
          from: "dashboard",
          event: "held",
        });
        yield* reading(lake, 6);
        const open = yield* portableSql(`
            select count(*)::int as transactions from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()
              and state like 'idle in transaction%'`);
        yield* lake.open;
        yield* statuses(panels);
        expect(open).toEqual([{ transactions: 0 }]);
      }),
    TEST_TIMEOUT_MS,
  );
});
