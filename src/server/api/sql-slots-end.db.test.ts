import { expect, layer } from "@effect/vitest";
import { testContext } from "@every-app/sdk/testing";
import { ConfigProvider, Context, Effect, Fiber, Layer, Result } from "effect";

import { requestPgLayer } from "../../db/database.ts";
import { QuerySlotsPg } from "../../query-slots/layer-pg.ts";
import { QueryCache, freshQueryCache } from "../hawkql/execute.ts";
import { Database, KeepAlive } from "../http/request-services.ts";
import { TokenCache } from "../ingest/token-authority.ts";
import { serveMcp } from "../standalone/mcp.ts";
import { EventQuery } from "../storage/event-query.ts";
import { ReplayStore } from "../storage/replay-store.ts";
import * as app from "../testing/app.ts";
import {
  onEachDatabase,
  portableSql,
  Postgres,
  TestDatabase,
} from "../testing/databases.ts";
import {
  twoProjects,
  requestDatabase,
  start,
  reading,
  held,
  statuses,
  replays,
} from "../testing/held-lake.ts";
import { hyperdriveProxy } from "../testing/hyperdrive-proxy.ts";
import { archiveQuery } from "../testing/issue-archive.ts";
import { logged } from "../testing/logs.ts";
import { leasingAll } from "../testing/query-slots.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { signedIn } from "../testing/users.ts";
import { toolDefinitions } from "../tools/index.ts";

const TEST_TIMEOUT_MS = 40_000;

onEachDatabase("SQL query slots", (it) => {
  it.effect(
    "end at the time limit, for a query still waiting and for one the lake never answers",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const began = performance.now();
        const panels = yield* start(
          lake,
          7,
          { from: "dashboard", event: "held" },
          { deadlineMs: 3000 },
        );
        yield* reading(lake, 6);
        expect(yield* statuses(panels)).toEqual(
          Array.from({ length: 7 }, () => 504),
        );
        expect(performance.now() - began).toBeLessThan(8000);
        expect(lake.reads).toEqual({ running: 0, most: 6 });
        expect(yield* portableSql("select * from query_slots")).toEqual([]);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect.each([
    { from: "dashboard", slots: 6 },
    { from: "key", slots: 3 },
  ] as const)(
    "are free once the work kept alive after a $from client hangs up is done",
    ({ from, slots }) =>
      logged((lines) =>
        Effect.gen(function* test() {
          yield* twoProjects;
          const lake = yield* held();
          const kept: Promise<unknown>[] = [];
          const panels = yield* start(
            lake,
            slots,
            { from, event: "held" },
            {
              keepAlive: (work) => {
                kept.push(work);
              },
            },
          );
          yield* reading(lake, slots);
          yield* Effect.forEach(panels, Fiber.interrupt);
          yield* Effect.promise(() => Promise.all(kept));
          expect(kept).toHaveLength(slots);
          expect(lake.reads.running).toBe(0);
          expect(yield* portableSql("select * from query_slots")).toEqual([]);
          expect(lines.filter((line) => line.includes("server_error"))).toEqual(
            [],
          );
        }),
      ),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "are free once an AI client cancels its execute_sql call",
    () =>
      Effect.gen(function* test() {
        yield* twoProjects;
        const lake = yield* held();
        const database = yield* requestDatabase;
        const kept: Promise<unknown>[] = [];
        const tools = toolDefinitions(() =>
          Context.make(Database, Result.succeed(database)).pipe(
            Context.add(EventQuery, archiveQuery(lake.archive)),
            Context.add(ReplayStore, replays),
            Context.add(TokenCache, freshTokens()),
            Context.add(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({}),
            ),
            Context.add(QueryCache, freshQueryCache()),
            Context.add(KeepAlive, (work) => {
              kept.push(work);
            }),
          ),
        );
        const client = new AbortController();
        const answer = serveMcp(tools, {
          user: signedIn("viewer"),
          // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
          env: {} as Env,
          ctx: testContext(),
          request: new Request(`${app.ORIGIN}/mcp`, {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "execute_sql",
                arguments: {
                  project_id: 1,
                  query:
                    "select count() as total from events where event != 'held'",
                },
              },
            }),
            signal: client.signal,
          }),
        }).then((response) => response.text());
        yield* reading(lake, 1);
        client.abort();
        yield* Effect.promise(() => Promise.allSettled([answer]));
        yield* Effect.promise(() => Promise.all(kept));
        expect(kept).toHaveLength(1);
        expect(lake.reads.running).toBe(0);
        expect(yield* portableSql("select * from query_slots")).toEqual([]);
      }),
    TEST_TIMEOUT_MS,
  );
});

layer(Postgres, { excludeTestServices: true })(
  "SQL query slots on Postgres",
  (it) => {
    it.effect("take one slot when the reply to a claim is lost", () =>
      Effect.gen(function* test() {
        yield* Effect.flatMap(TestDatabase, ({ empty }) => empty);
        const proxy = yield* hyperdriveProxy;
        const slots = QuerySlotsPg.pipe(
          Layer.provide(requestPgLayer(proxy.url)),
        );
        yield* Effect.gen(function* () {
          yield* proxy.loseReply("SELECT 1");
          const leased = yield* leasingAll("api", 1, 1);
          expect(leased.admitted).toBe(1);
          expect(
            yield* portableSql("select slot from query_slots"),
          ).toHaveLength(1);
          yield* leased.finish;
          expect(yield* portableSql("select slot from query_slots")).toEqual(
            [],
          );
        }).pipe(Effect.provide(slots));
      }),
    );
  },
);
