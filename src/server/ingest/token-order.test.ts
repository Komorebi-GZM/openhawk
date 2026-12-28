import { expect, layer } from "@effect/vitest";
import { Clock, Deferred, Duration, Effect, Fiber, Option } from "effect";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { testApp } from "../testing/app.ts";
import {
  digestOf,
  down,
  isolate,
  projectRow,
  queried,
  refused,
  rows,
  settle,
  throughFailover,
} from "../testing/token-isolate.ts";
import { TOKEN_CACHE_LIMITS } from "./token-authority.ts";

layer(testApp)("the project token cache when answers overlap", (cache) => {
  cache.effect(
    "a not-found answer that lands after the lookup budget still removes the row kept for an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_late_denial";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 30)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = (query) =>
          query === 2
            ? Effect.as(
                TestClock.withLive(Effect.sleep(Duration.millis(1600))),
                [],
              )
            : Effect.fail(refused);
        const pending = yield* Effect.forkChild(worker.flags(token));
        yield* TestClock.withLive(Effect.sleep(Duration.millis(1700)));
        yield* throughFailover;
        expect((yield* Fiber.join(pending)).status).toBe(503);
      }),
    { timeout: 15_000 },
  );

  cache.effect(
    "of two overlapping replay lookups, the one that started later decides the row kept for an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_overlap";
        const digest = yield* digestOf(token);
        const first = yield* Deferred.make<boolean>();
        const second = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          Effect.as(Deferred.await(query === 1 ? first : second), [
            {
              ...projectRow(digest, 31),
              anonymizeIps: query === 2,
              erased: [],
            },
          ]),
        );
        const older = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 1);
        const newer = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 2);
        yield* Deferred.succeed(first, true);
        yield* Fiber.join(older);
        yield* Deferred.succeed(second, true);
        yield* Fiber.join(newer);
        const known = yield* worker.authority.lastKnown(digest);
        expect(Option.map(known, (row) => row.anonymizeIps)).toEqual(
          Option.some(true),
        );
      }),
  );

  cache.effect(
    "an older replay answer that lands last does not replace the newer row kept for an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_overlap_reversed";
        const digest = yield* digestOf(token);
        const first = yield* Deferred.make<boolean>();
        const second = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          Effect.as(Deferred.await(query === 1 ? first : second), [
            {
              ...projectRow(digest, 37),
              anonymizeIps: query === 2,
              erased: [],
            },
          ]),
        );
        const older = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 1);
        const newer = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 2);
        yield* Deferred.succeed(second, true);
        yield* Fiber.join(newer);
        yield* Deferred.succeed(first, true);
        yield* Fiber.join(older);
        const known = yield* worker.authority.lastKnown(digest);
        expect(Option.map(known, (row) => row.anonymizeIps)).toEqual(
          Option.some(true),
        );
      }),
  );

  cache.effect(
    "a replay miss that lands after a newer lookup found the token keeps the newer answer",
    () =>
      Effect.gen(function* () {
        const token = "phc_late_miss";
        const digest = yield* digestOf(token);
        const release = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          query === 1
            ? Effect.as(Deferred.await(release), [])
            : Effect.succeed([projectRow(digest, 32)]),
        );
        const replay = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 1);
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(replay);
        expect((yield* worker.flags(token)).status).toBe(200);
        expect(Option.isSome(yield* worker.authority.lastKnown(digest))).toBe(
          true,
        );
      }),
  );

  cache.effect.each(["flags", "replay"] as const)(
    "a not-found answer to a later %s lookup drops the grant an older lookup cached",
    (later) =>
      Effect.gen(function* () {
        const token = `phc_later_denial_${later}`;
        const digest = yield* digestOf(token);
        const first = yield* Deferred.make<boolean>();
        const second = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          query === 1
            ? Effect.as(Deferred.await(first), [projectRow(digest, 38)])
            : Effect.as(Deferred.await(second), []),
        );
        const older = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 1);
        const newer = yield* Effect.forkChild(
          later === "flags"
            ? Effect.asVoid(worker.flags(token))
            : Effect.asVoid(
                worker.authority.readRecording(worker.fake, digest, ["s-1"]),
              ),
        );
        yield* queried(worker.postgres, 2);
        yield* Deferred.succeed(first, true);
        expect((yield* Fiber.join(older)).status).toBe(200);
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* Deferred.succeed(second, true);
        yield* Fiber.join(newer);
        expect((yield* worker.flags(token)).status).toBe(401);
        yield* worker.capture(token, "after");
        expect(worker.sent).toEqual([]);
      }),
  );

  cache.effect(
    "a not-found answer that lands after the lookup budget drops the grant an older lookup cached",
    () =>
      Effect.gen(function* () {
        const token = "phc_late_later_denial";
        const digest = yield* digestOf(token);
        const first = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) => {
          if (query === 1) {
            return Effect.as(Deferred.await(first), [projectRow(digest, 39)]);
          }
          return query === 2
            ? Effect.as(
                TestClock.withLive(Effect.sleep(Duration.millis(1600))),
                [],
              )
            : Effect.fail(refused);
        });
        const older = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 1);
        const newer = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 2);
        yield* Deferred.succeed(first, true);
        expect((yield* Fiber.join(older)).status).toBe(200);
        yield* TestClock.withLive(Effect.sleep(Duration.millis(1700)));
        yield* throughFailover;
        expect((yield* Fiber.join(newer)).status).toBe(503);
      }),
    { timeout: 15_000 },
  );

  cache.effect(
    "a not-found answer to an older lookup keeps the grant a later lookup cached",
    () =>
      Effect.gen(function* () {
        const token = "phc_older_denial";
        const digest = yield* digestOf(token);
        const release = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          query === 1
            ? Effect.as(Deferred.await(release), [])
            : Effect.succeed([projectRow(digest, 40)]),
        );
        const older = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 1);
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* Deferred.succeed(release, true);
        expect((yield* Fiber.join(older)).status).toBe(401);
        expect((yield* worker.flags(token)).status).toBe(200);
        expect(worker.postgres.queries).toBe(2);
      }),
  );

  cache.effect(
    "a replay lookup is not failed by another request's lookup of the same token",
    () =>
      Effect.gen(function* () {
        const token = "phc_neighbour";
        const digest = yield* digestOf(token);
        const replayAnswer = yield* Deferred.make<boolean>();
        const flagsAnswer = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          query === 1
            ? Effect.as(Deferred.await(replayAnswer), [
                { ...projectRow(digest, 33), erased: [] },
              ])
            : Effect.as(Deferred.await(flagsAnswer), [
                projectRow(digest, 33),
                projectRow(digest, 34),
              ]),
        );
        const replay = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 1);
        const flags = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 2);
        yield* Deferred.succeed(replayAnswer, true);
        yield* settle;
        yield* Deferred.succeed(flagsAnswer, true);
        expect((yield* Fiber.join(flags)).status).toBe(503);
        expect((yield* Fiber.join(replay)).row?.id).toBe(33);
      }),
  );

  cache.effect(
    "a connection Postgres closes during startup counts as unreachable",
    () =>
      Effect.gen(function* () {
        const token = "phc_startup_close";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 35)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = () =>
          Effect.fail(
            new SqlError({
              reason: new ConnectionError({
                cause: new Error("Connection closed during startup"),
                message: "PgConnection: Connection closed during startup",
                operation: "connect",
              }),
            }),
          );
        const pending = yield* Effect.forkChild(worker.flags(token));
        yield* throughFailover;
        expect((yield* Fiber.join(pending)).status).toBe(200);
      }),
  );

  cache.effect(
    "a replay request that sees the clock move back also drops the rows kept for an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_replay_clock_back";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 36)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 60_000);
        worker.postgres.answer = down;
        yield* Effect.exit(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* TestClock.adjust(Duration.millis(60_000));
        const pending = yield* Effect.forkChild(worker.flags(token));
        yield* throughFailover;
        expect((yield* Fiber.join(pending)).status).toBe(503);
      }),
  );
});
