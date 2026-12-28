import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber, Layer } from "effect";

import { postgresDatabase, requestPgLayer } from "../../db/database.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer, adminQuery } from "../testing/admin-database.ts";
import { call, testApp } from "../testing/app.ts";
import { hyperdriveProxy } from "../testing/hyperdrive-proxy.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { makeTokenCache, TOKEN_CACHE_LIMITS } from "./token-authority.ts";

const ANSWER_WITHIN = Duration.millis(2000);
const UNKNOWN_WITHIN = Duration.millis(4000);
const DRAINED_WITHIN = Duration.seconds(8);

beforeEach(() =>
  Effect.gen(function* () {
    yield* adminQuery("truncate projects restart identity cascade");
    yield* adminQuery(
      "insert into projects (token, name) values ('phc_known', 'known'), ('phc_unseen', 'unseen')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

const lockedProjects = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  const locked = yield* Deferred.make<boolean>();
  const release = yield* Deferred.make<boolean>();
  const locker = yield* Effect.forkScoped(
    sql.withTransaction(
      Effect.andThen(
        sql`lock table projects in access exclusive mode`,
        Effect.andThen(Deferred.succeed(locked, true), Deferred.await(release)),
      ),
    ),
  );
  yield* Deferred.await(locked);
  return Effect.andThen(Deferred.succeed(release, true), Fiber.join(locker));
});

const worker = Effect.gen(function* () {
  const pooler = yield* hyperdriveProxy;
  const database = postgresDatabase(requestPgLayer(pooler.url));
  const tokens = yield* makeTokenCache({ ...TOKEN_CACHE_LIMITS, foundMs: 0 });
  const sent: StreamRecord[] = [];
  const sink = pipelineEventSink(
    { database, tokens },
    {
      append: (records) =>
        Effect.sync(() => {
          sent.push(...records);
        }),
    },
    bucketReplayStore(memoryBucket()),
  );
  const resources = { database, sink, tokens };
  return {
    sent,
    clients: pooler.clients,
    capture: (token: string, event: string) =>
      call(
        "/e/",
        {
          method: "POST",
          body: JSON.stringify({
            event,
            properties: { token, distinct_id: "visitor" },
          }),
        },
        resources,
      ),
    flags: (token: string) =>
      call(
        "/flags/?v=2&config=true",
        {
          method: "POST",
          body: JSON.stringify({ token, distinct_id: "visitor" }),
        },
        resources,
      ),
    config: (token: string) => call(`/array/${token}/config`, {}, resources),
  };
});

const statusWithin = <Failure, Requires>(
  limit: Duration.Duration,
  answer: Effect.Effect<{ readonly status: number }, Failure, Requires>,
) =>
  Effect.map(Effect.timed(answer), ([took, { status }]) => ({
    status,
    inTime: Duration.isLessThan(took, limit),
  }));

const waitingOnLocks = Effect.map(
  adminQuery(
    "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
  ),
  (waiting) => waiting.length,
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "project tokens while every Postgres query hangs and the pooler loses cancel requests",
  (it) => {
    it.effect(
      "a known token is answered within 2 s, each time it is asked for",
      () =>
        Effect.gen(function* () {
          const app = yield* worker;
          expect((yield* app.capture("phc_known", "before")).status).toBe(200);
          const release = yield* lockedProjects;
          const answers = yield* Effect.all(
            [
              app.capture("phc_known", "first"),
              app.capture("phc_known", "second"),
              app.flags("phc_known"),
              app.config("phc_known"),
            ].map((answer) => statusWithin(ANSWER_WITHIN, answer)),
            { concurrency: "unbounded" },
          );
          expect(answers).toEqual(
            answers.map(() => ({ status: 200, inTime: true })),
          );
          expect(
            yield* statusWithin(
              ANSWER_WITHIN,
              app.capture("phc_known", "third"),
            ),
          ).toEqual({ status: 200, inTime: true });
          expect(
            app.sent.map((row) => `${row.event} ${row.project_id}`).toSorted(),
          ).toEqual(["before 1", "first 1", "second 1", "third 1"]);
          yield* release;
        }).pipe(Effect.scoped),
      30_000,
    );

    it.effect(
      "a token never looked up is refused with 503, and nothing is sent",
      () =>
        Effect.gen(function* () {
          const app = yield* worker;
          const release = yield* lockedProjects;
          const answers = yield* Effect.all(
            [
              app.capture("phc_unseen", "during"),
              app.flags("phc_unseen"),
              app.config("phc_unseen"),
            ].map((answer) => statusWithin(UNKNOWN_WITHIN, answer)),
            { concurrency: "unbounded" },
          );
          expect(answers).toEqual(
            answers.map(() => ({ status: 503, inTime: true })),
          );
          expect(app.sent).toEqual([]);
          yield* release;
        }).pipe(Effect.scoped),
      30_000,
    );

    it.effect(
      "abandoned lookups close their connections, and lookups after the lock read current rows",
      () =>
        Effect.gen(function* () {
          const app = yield* worker;
          expect((yield* app.flags("phc_known")).status).toBe(200);
          const release = yield* lockedProjects;
          yield* Effect.all(
            [
              app.flags("phc_known"),
              app.flags("phc_known"),
              app.flags("phc_known"),
            ],
            { concurrency: "unbounded" },
          );
          yield* Effect.sleep(DRAINED_WITHIN);
          expect(yield* app.clients).toBe(0);
          yield* release;
          yield* Effect.sleep("500 millis");
          expect(yield* waitingOnLocks).toBe(0);
          yield* adminQuery("delete from projects where token = 'phc_known'");
          expect((yield* app.flags("phc_known")).status).toBe(401);
          expect((yield* app.flags("phc_unseen")).status).toBe(200);
          yield* Effect.sleep("500 millis");
          expect(yield* app.clients).toBe(0);
        }).pipe(Effect.scoped),
      40_000,
    );
  },
);
