import { PgClient } from "@effect/sql-pg";
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect";

import { TestDatabase } from "./databases.ts";
import { testDatabaseLayer } from "./test-database.ts";

const otherSession = testDatabaseLayer(1).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);

const started = <Failure, Services>(
  other: PgClient.PgClient,
  work: Effect.Effect<unknown, Failure, Services>,
  others: number,
) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<true>();
    const fiber = yield* work.pipe(
      Effect.ensuring(Deferred.succeed(done, true)),
      Effect.forkDetach({ startImmediately: true }),
    );
    let waiting = 0;
    while (waiting <= others && !(yield* Deferred.isDone(done))) {
      yield* other`select pg_stat_clear_snapshot()`;
      const [row] = yield* other<{ waiting: number }>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      waiting = row?.waiting ?? 0;
    }
    return { fiber, waits: !(yield* Deferred.isDone(done)) };
  });

export const overlapped = <Failure, Services, NextFailure, NextServices>(
  hold: string,
  first: Effect.Effect<unknown, Failure, Services>,
  second: Effect.Effect<unknown, NextFailure, NextServices>,
) =>
  Effect.gen(function* () {
    const { dialect } = yield* TestDatabase;
    if (dialect === "d1") {
      yield* first;
      yield* second;
      return;
    }
    yield* Effect.gen(function* () {
      const other = yield* PgClient.PgClient;
      const [one, two] = yield* other.withTransaction(
        Effect.gen(function* () {
          yield* other.unsafe(hold);
          const before = yield* started(other, first, 0);
          const after = yield* started(other, second, before.waits ? 1 : 0);
          return [before.fiber, after.fiber] as const;
        }),
      );
      yield* Fiber.join(one);
      yield* Fiber.join(two);
    }).pipe(Effect.provide(otherSession), Effect.scoped);
  });
