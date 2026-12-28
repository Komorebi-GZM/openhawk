import { PgClient } from "@effect/sql-pg";
import { beforeAll, expect, layer } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Schedule } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { freshQueryCache } from "../hawkql/execute.ts";
import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import {
  adminLayer,
  KEYS,
  SEED_TIMEOUT_MS,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { hawkqlSyntax, sample } from "../testing/sql-archive.ts";

const replays = bucketReplayStore(memoryBucket());

interface Init {
  readonly project?: 1 | 2;
  readonly queryCache?: ReturnType<typeof freshQueryCache>;
}

const exchange = (query: string, init: Init = {}) => {
  const project = init.project ?? 1;
  return app.call(
    `/api/projects/${project}/query/`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${KEYS[project]}` },
      body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
    },
    {
      database: adminLayer,
      replays,
      ...(init.queryCache === undefined ? {} : { queryCache: init.queryCache }),
    },
  );
};

const countingArchive = (
  rows: readonly StreamRecord[],
  gate: Option.Option<Deferred.Deferred<void>>,
) => {
  const archive = issueArchive(rows, hawkqlSyntax);
  const basin = { requests: 0 };
  const real = archive.client;
  archive.client = HttpClient.make((request) =>
    Effect.gen(function* () {
      basin.requests += 1;
      if (Option.isSome(gate) && basin.requests === 1) {
        yield* Deferred.await(gate.value);
      }
      return yield* real.execute(request);
    }),
  );
  return { archive, basin };
};

const inArchive = <Value, Requirements>(
  archive: ReturnType<typeof issueArchive>,
  call: Effect.Effect<Value, never, Requirements>,
) => Effect.provideService(call, EventQuery, archiveQuery(archive));

const ROWS = [sample(1, 1), sample(1, 2), sample(2, 1)];

const setCounts = (project: number, count: number) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    yield* sql`delete from event_counts where project_id = ${project}`;
    if (count > 0) {
      yield* sql`insert into event_counts (project_id, hour, event, count)
        values (${project}, '2026-12-07T13:00:00Z', ${`event-p${project}`}, ${count})`;
    }
  });

beforeAll(
  () =>
    Effect.gen(function* () {
      yield* seedTwoProjects;
      const sql = yield* PgClient.PgClient;
      yield* sql`delete from event_counts`;
    }).pipe(Effect.provide(adminLayer)),
  SEED_TIMEOUT_MS,
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "HawkQL admission and caching",
  (it) => {
    it.effect(
      "cancels a Basin response past the byte guard with 422 result_too_large and no rows",
      () =>
        Effect.gen(function* () {
          const { archive } = countingArchive(
            Array.from({ length: 17 }, (_unused, index) =>
              sample(1, index, 1_000_000),
            ),
            Option.none(),
          );
          const answer = yield* inArchive(
            archive,
            exchange("select properties from events"),
          );
          expect([answer.status, answer.body]).toEqual([
            422,
            {
              type: "validation_error",
              code: "result_too_large",
              detail:
                "The query result is larger than 16777216 bytes. Aggregate, select fewer columns, or add a LIMIT.",
              attr: "query",
            },
          ]);
        }),
    );

    it.effect("answers 503 with Retry-After when Basin fails", () =>
      Effect.gen(function* () {
        const archive = issueArchive(ROWS, hawkqlSyntax);
        archive.client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                { success: false, errors: [{ message: "unknown field" }] },
                { status: 400 },
              ),
            ),
          ),
        );
        const answer = yield* inArchive(
          archive,
          exchange("select count() as n from events"),
        );
        expect([answer.status, answer.headers["retry-after"]]).toEqual([
          503,
          "5",
        ]);
      }),
    );

    it.effect(
      "answers a query from its own Basin read while an identical one waits on Basin, then serves the next from cache",
      () =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const { archive, basin } = countingArchive(ROWS, Option.some(gate));
          const queryCache = freshQueryCache();
          const ask = inArchive(
            archive,
            exchange("select count() as n from events", { queryCache }),
          );
          const held = yield* Effect.forkChild(ask);
          const own = yield* Effect.gen(function* () {
            yield* Effect.repeat(
              Effect.sync(() => basin.requests),
              {
                schedule: Schedule.spaced("5 millis"),
                until: (requests) => requests >= 1,
              },
            );
            return yield* ask;
          }).pipe(Effect.ensuring(Deferred.done(gate, Exit.void)));
          expect([own.status, own.body]).toMatchObject([
            200,
            { results: [[2]] },
          ]);
          expect(basin.requests).toBe(2);
          const released = yield* Fiber.join(held);
          expect([released.status, released.body]).toMatchObject([
            200,
            { results: [[2]] },
          ]);
          const later = yield* ask;
          expect(later.body).toMatchObject({ results: [[2]] });
          expect(basin.requests).toBe(2);
        }),
    );

    it.effect(
      "keeps queries that compile to the same SQL but name their columns differently apart",
      () =>
        Effect.gen(function* () {
          const { archive } = countingArchive(ROWS, Option.none());
          const queryCache = freshQueryCache();
          const named = (alias: string) =>
            inArchive(
              archive,
              exchange(`select count() as ${alias} from events`, {
                queryCache,
              }),
            );
          expect((yield* named("total")).body).toMatchObject({
            columns: ["total"],
          });
          expect((yield* named("events")).body).toMatchObject({
            columns: ["events"],
          });
        }),
    );

    it.effect(
      "misses the cache after an erasure, a retention change or new counted events",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          const { archive, basin } = countingArchive(ROWS, Option.none());
          const queryCache = freshQueryCache();
          const run = () =>
            inArchive(
              archive,
              exchange("select count() as n from events", { queryCache }),
            );
          const runs = [yield* run(), yield* run()];
          expect(basin.requests).toBe(1);
          yield* sql`insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
            values (1, 'someone-else', now())`;
          runs.push(yield* run(), yield* run());
          expect(basin.requests).toBe(2);
          yield* sql`update projects set event_retention_days = event_retention_days - 1 where id = 1`;
          runs.push(yield* run());
          expect(basin.requests).toBe(3);
          yield* setCounts(1, 2);
          runs.push(yield* run(), yield* run());
          expect(basin.requests).toBe(4);
          const other = yield* inArchive(
            archive,
            exchange("select count() as n from events", {
              queryCache,
              project: 2,
            }),
          );
          expect(basin.requests).toBe(5);
          expect(other.body).toMatchObject({ results: [[1]] });
          expect(runs.map(({ status }) => status)).toEqual(
            Array.from({ length: 7 }, () => 200),
          );
          yield* sql`delete from basin_erasure where project_id = 1`;
          yield* sql`update projects set event_retention_days = event_retention_days + 1 where id = 1`;
          yield* setCounts(1, 0);
        }),
    );
  },
);
