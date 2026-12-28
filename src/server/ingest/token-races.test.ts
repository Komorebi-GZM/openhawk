import { expect, layer } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Scheduler,
} from "effect";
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
} from "../testing/token-isolate.ts";
import { TOKEN_CACHE_LIMITS } from "./token-authority.ts";

layer(testApp)("the project token cache under races", (cache) => {
  cache.effect(
    "a lookup that answers after its token was forgotten leaves no row for an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_forgotten_mid_lookup";
        const digest = yield* digestOf(token);
        const release = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, () =>
          Effect.as(Deferred.await(release), [projectRow(digest, 20)]),
        );
        const pending = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 1);
        yield* worker.authority.forget(digest);
        yield* Deferred.succeed(release, true);
        expect((yield* Fiber.join(pending)).status).toBe(200);
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "a replay answer that lands after Postgres denied the token does not bring it back",
    () =>
      Effect.gen(function* () {
        const token = "phc_denied_mid_replay";
        const digest = yield* digestOf(token);
        const release = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          query === 1
            ? Effect.as(Deferred.await(release), [
                { ...projectRow(digest, 21), erased: [] },
              ])
            : Effect.succeed([]),
        );
        const replay = yield* Effect.forkChild(
          worker.authority.readRecording(worker.fake, digest, ["s-1"]),
        );
        yield* queried(worker.postgres, 1);
        expect((yield* worker.flags(token)).status).toBe(401);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(replay);
        expect((yield* worker.flags(token)).status).toBe(401);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.unknownMs));
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "a token seen only through replay is served in an outage with the settings replay saw last",
    () =>
      Effect.gen(function* () {
        const token = "phc_replay_only";
        const digest = yield* digestOf(token);
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
          Effect.succeed([
            {
              ...projectRow(digest, 22),
              anonymizeIps: query > 1,
              erased: [],
            },
          ]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        yield* worker.authority.readRecording(worker.fake, digest, ["s-1"]);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = down;
        const known = yield* worker.authority.lastKnown(digest);
        expect(Option.map(known, (row) => row.anonymizeIps)).toEqual(
          Option.some(true),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
      }),
  );

  cache.effect(
    "a refreshed row too large to keep drops the older row instead of serving it in an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_grown";
        const digest = yield* digestOf(token);
        const limits = { ...TOKEN_CACHE_LIMITS, rowBytes: 1024 };
        const worker = isolate(limits, (query) =>
          rows([
            projectRow(
              digest,
              23,
              query === 1 ? {} : { note: "x".repeat(2048) },
            ),
          ])(query),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(limits.foundMs));
        expect((yield* worker.flags(token)).status).toBe(200);
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "an ambiguous answer that arrives after the lookup budget is never treated as a timeout",
    () =>
      Effect.gen(function* () {
        const token = "phc_late_duplicate";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 24)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = () =>
          Effect.as(TestClock.withLive(Effect.sleep(Duration.millis(1600))), [
            projectRow(digest, 24),
            projectRow(digest, 25),
          ]);
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
    { timeout: 15_000 },
  );

  cache.effect(
    "a clock that moves back drops cached grants and rows kept for an outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_clock_back";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 26)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        const now = yield* Clock.currentTimeMillis;
        yield* TestClock.setTime(now - 60_000);
        worker.postgres.answer = rows([]);
        expect((yield* worker.flags(token)).status).toBe(401);
        worker.postgres.answer = rows([projectRow(digest, 26)]);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 60_000);
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "a request whose clock trails another request's by a few milliseconds keeps cached grants",
    () =>
      Effect.gen(function* () {
        const token = "phc_clock_lag";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 27)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 34);
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(200);
        expect(worker.postgres.queries).toBe(1);
      }),
  );

  cache.effect(
    "a grant past its 30 s is looked up again by a request whose clock trails another request's",
    () =>
      Effect.gen(function* () {
        const token = "phc_lag_expired";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 28)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = rows([]);
        expect((yield* worker.flags("phc_lag_expired_other")).status).toBe(401);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 34);
        expect((yield* worker.flags(token)).status).toBe(401);
      }),
  );

  cache.effect(
    "a row kept for an outage past its stale limit is not served to a request whose clock trails another request's",
    () =>
      Effect.gen(function* () {
        const token = "phc_lag_stale";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 29)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.staleMs));
        worker.postgres.answer = rows([]);
        expect((yield* worker.flags("phc_lag_stale_other")).status).toBe(401);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 34);
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "a lookup that ends after a grant expired moves the clock a trailing request is judged by",
    () =>
      Effect.gen(function* () {
        const token = "phc_lag_crossing";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 30)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(
          Duration.millis(TOKEN_CACHE_LIMITS.foundMs - 10),
        );
        worker.postgres.answer = () =>
          Effect.as(Effect.sleep(Duration.millis(24)), []);
        const crossing = yield* Effect.forkChild(
          worker.flags("phc_lag_crossing_other"),
        );
        yield* queried(worker.postgres, 2);
        yield* TestClock.adjust(Duration.millis(24));
        expect((yield* Fiber.join(crossing)).status).toBe(401);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 34);
        worker.postgres.answer = rows([]);
        expect((yield* worker.flags(token)).status).toBe(401);
      }),
  );

  cache.effect(
    "a not-found replay answer that lands after the lookup budget drops the grant an older lookup cached",
    () =>
      Effect.gen(function* () {
        const token = "phc_late_replay_denial";
        const digest = yield* digestOf(token);
        const first = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, (query) => {
          if (query === 1) {
            return Effect.as(Deferred.await(first), [projectRow(digest, 42)]);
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
        const newer = yield* Effect.forkChild(
          Effect.exit(
            worker.authority.readRecording(worker.fake, digest, ["s-1"]),
          ),
        );
        yield* queried(worker.postgres, 2);
        yield* Deferred.succeed(first, true);
        expect((yield* Fiber.join(older)).status).toBe(200);
        yield* Fiber.join(newer);
        expect(yield* worker.authority.lastKnown(digest)).toEqual(
          Option.none(),
        );
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
    { timeout: 15_000 },
  );

  cache.effect.each(["read", "readRecording"] as const)(
    "a later not-found answer wins wherever the scheduler pauses the older %s lookup",
    (lookup) =>
      Effect.gen(function* () {
        const digest = yield* digestOf("phc_paused_denial");
        for (let olderOps = 1; olderOps <= 60; olderOps++) {
          const release = yield* Deferred.make<boolean>();
          const worker = isolate(TOKEN_CACHE_LIMITS, (query) =>
            Effect.as(
              Deferred.await(release),
              query === 1 ? [{ ...projectRow(digest, 41), erased: [] }] : [],
            ),
          );
          const ask =
            lookup === "read"
              ? Effect.asVoid(worker.authority.read(worker.fake, digest))
              : Effect.asVoid(
                  worker.authority.readRecording(worker.fake, digest, ["s-1"]),
                );
          const older = yield* Effect.forkChild(
            Effect.provideService(ask, Scheduler.MaxOpsBeforeYield, olderOps),
          );
          yield* queried(worker.postgres, 1);
          const newer = yield* Effect.forkChild(ask);
          yield* queried(worker.postgres, 2);
          yield* Deferred.succeed(release, true);
          yield* Fiber.join(older);
          yield* Fiber.join(newer);
          expect(
            [
              yield* worker.authority.lastKnown(digest),
              yield* worker.authority.read(worker.fake, digest),
            ],
            `paused every ${olderOps} operations`,
          ).toEqual([Option.none(), null]);
        }
      }),
  );
});
