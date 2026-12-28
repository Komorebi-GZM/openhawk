import { expect, layer } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { testApp } from "../testing/app.ts";
import {
  digestOf,
  down,
  isolate,
  oneSecond,
  projectRow,
  queried,
  rows,
  sentEvents,
  throughFailover,
} from "../testing/token-isolate.ts";
import { TOKEN_CACHE_LIMITS } from "./token-authority.ts";

layer(testApp)("the project token cache", (cache) => {
  cache.effect(
    "once requests that missed together have answered, later ones within 30 s cost no Postgres query",
    () =>
      Effect.gen(function* () {
        const token = "phc_shared";
        const digest = yield* digestOf(token);
        const release = yield* Deferred.make<boolean>();
        const worker = isolate(TOKEN_CACHE_LIMITS, () =>
          Effect.as(Deferred.await(release), [projectRow(digest, 7)]),
        );
        const together = yield* Effect.forkChild(
          Effect.all(
            [
              worker.capture(token, "one"),
              worker.capture(token, "two"),
              worker.flags(token),
              worker.config(token),
            ],
            { concurrency: "unbounded" },
          ),
        );
        yield* queried(worker.postgres, 4);
        yield* Deferred.succeed(release, true);
        const answers = yield* Fiber.join(together);
        expect(answers.map((answer) => answer.status)).toEqual([
          200, 200, 200, 200,
        ]);
        yield* TestClock.adjust(Duration.millis(29_999));
        expect((yield* worker.capture(token, "three")).status).toBe(200);
        expect((yield* worker.flags(token)).status).toBe(200);
        expect((yield* worker.config(token)).status).toBe(200);
        expect(worker.postgres.queries).toBe(4);
      }),
  );

  cache.effect("a revoked token is refused once its 30 s are up", () =>
    Effect.gen(function* () {
      const token = "phc_revoked";
      const digest = yield* digestOf(token);
      const worker = isolate(TOKEN_CACHE_LIMITS, rows([projectRow(digest, 8)]));
      expect((yield* worker.capture(token, "before")).status).toBe(200);
      worker.postgres.answer = rows([]);
      yield* TestClock.adjust(Duration.millis(29_999));
      expect((yield* worker.capture(token, "cached")).status).toBe(200);
      yield* TestClock.adjust(Duration.millis(1));
      yield* worker.capture(token, "after");
      expect((yield* worker.flags(token)).status).toBe(401);
      expect(sentEvents(worker.sent)).toEqual([
        ["before", 8],
        ["cached", 8],
      ]);
      expect(worker.postgres.queries).toBe(2);
    }),
  );

  cache.effect(
    "while Postgres is down, a token this isolate saw keeps capture, flags and config working",
    () =>
      Effect.gen(function* () {
        const token = "phc_outage";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 41, { autocapture_opt_out: true })]),
        );
        expect((yield* worker.capture(token, "before")).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(30_000));
        worker.postgres.answer = down;

        const during = yield* Effect.forkChild(worker.capture(token, "during"));
        yield* throughFailover;
        expect((yield* Fiber.join(during)).status).toBe(200);
        expect(sentEvents(worker.sent)).toEqual([
          ["before", 41],
          ["during", 41],
        ]);
        const flags = yield* worker.flags(token);
        expect(flags.status).toBe(200);
        expect(flags.body).toMatchObject({
          flags: {},
          autocapture_opt_out: true,
        });
        const config = yield* worker.config(token);
        expect(config.status).toBe(200);
        expect(config.body).toMatchObject({
          autocapture_opt_out: true,
        });
      }),
  );

  cache.effect(
    "while Postgres is down, a token this isolate never saw still gets 503, so SDKs retry",
    () =>
      Effect.gen(function* () {
        const worker = isolate(TOKEN_CACHE_LIMITS, down);
        expect((yield* worker.flags("phc_unseen")).status).toBe(503);
        expect((yield* worker.config("phc_unseen")).status).toBe(503);
        const during = yield* Effect.forkChild(
          worker.capture("phc_unseen", "during"),
        );
        yield* throughFailover;
        expect((yield* Fiber.join(during)).status).toBe(503);
        expect(worker.sent).toEqual([]);
      }),
  );

  cache.effect(
    "a token Postgres no longer knows is not served during a later outage",
    () =>
      Effect.gen(function* () {
        const token = "phc_deleted";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 5)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(30_000));
        worker.postgres.answer = rows([]);
        expect((yield* worker.flags(token)).status).toBe(401);
        yield* TestClock.adjust(Duration.millis(5000));
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "a forgotten token is looked up again at once and has no last good row",
    () =>
      Effect.gen(function* () {
        const token = "phc_changed";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 14)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* worker.authority.forget(digest);
        worker.postgres.answer = down;
        expect((yield* worker.flags(token)).status).toBe(503);
        expect(worker.postgres.queries).toBe(2);
      }),
  );

  cache.effect(
    "a failed lookup is not cached: the next request asks Postgres again",
    () =>
      Effect.gen(function* () {
        const token = "phc_flaky";
        const digest = yield* digestOf(token);
        const worker = isolate(TOKEN_CACHE_LIMITS, down);
        expect((yield* worker.flags(token)).status).toBe(503);
        worker.postgres.answer = rows([projectRow(digest, 6)]);
        expect((yield* worker.flags(token)).status).toBe(200);
        expect(worker.postgres.queries).toBe(2);
      }),
  );

  cache.effect(
    "only an unreachable Postgres falls back to the last good row, never a bad answer",
    () =>
      Effect.gen(function* () {
        const token = "phc_malformed";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 8)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(30_000));
        worker.postgres.answer = rows([{ id: "8" }]);
        expect((yield* worker.flags(token)).status).toBe(503);
        worker.postgres.answer = rows([
          projectRow(digest, 8),
          projectRow(digest, 9),
        ]);
        expect((yield* worker.flags(token)).status).toBe(503);
      }),
  );

  cache.effect(
    "a lookup that times out answers from the last good row, and one for a token never seen is tried again",
    () =>
      Effect.gen(function* () {
        const token = "phc_slow";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 3)]),
        );
        expect((yield* worker.flags(token)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(30_000));
        worker.postgres.answer = () => Effect.never;
        const known = yield* Effect.forkChild(worker.flags(token));
        yield* throughFailover;
        expect((yield* Fiber.join(known)).status).toBe(200);
        expect(worker.postgres.queries).toBe(2);
        worker.postgres.answer = (query) =>
          query === 3 ? Effect.never : Effect.succeed([]);
        const unseen = yield* Effect.forkChild(worker.flags("phc_unseen"));
        yield* throughFailover;
        expect((yield* Fiber.join(unseen)).status).toBe(401);
        expect(worker.postgres.queries).toBe(4);
      }),
  );

  cache.effect("the last good row is served only up to the stale limit", () =>
    Effect.gen(function* () {
      const token = "phc_stale";
      const digest = yield* digestOf(token);
      const worker = isolate(
        { ...TOKEN_CACHE_LIMITS, staleMs: 60_000 },
        rows([projectRow(digest, 4)]),
      );
      expect((yield* worker.flags(token)).status).toBe(200);
      worker.postgres.answer = down;
      yield* TestClock.adjust(Duration.millis(59_999));
      expect((yield* worker.flags(token)).status).toBe(200);
      yield* TestClock.adjust(Duration.millis(1));
      expect((yield* worker.flags(token)).status).toBe(503);
    }),
  );

  cache.effect(
    "the cache holds at most its capacity, dropping the oldest token first",
    () =>
      Effect.gen(function* () {
        const tokens = ["phc_first", "phc_second", "phc_third"];
        const digests = yield* Effect.forEach(tokens, digestOf);
        const worker = isolate(
          { ...TOKEN_CACHE_LIMITS, capacity: 2 },
          (query) =>
            Effect.succeed([projectRow(digests[query - 1] ?? "", query)]),
        );
        for (const token of tokens) {
          expect((yield* worker.flags(token)).status).toBe(200);
        }
        yield* TestClock.adjust(Duration.millis(30_000));
        worker.postgres.answer = down;
        expect(
          yield* Effect.forEach(tokens, (token) =>
            Effect.map(worker.flags(token), (answer) => answer.status),
          ),
        ).toEqual([503, 200, 200]);
        expect(worker.postgres.queries).toBe(6);
      }),
  );

  cache.effect(
    "a found project stays fresh for 30 s from the start of its lookup",
    () =>
      Effect.gen(function* () {
        const token = "phc_slow_lookup";
        const digest = yield* digestOf(token);
        const worker = isolate(TOKEN_CACHE_LIMITS, () =>
          Effect.as(Effect.sleep(Duration.millis(1000)), [
            projectRow(digest, 13),
          ]),
        );
        const first = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 1);
        yield* oneSecond;
        expect((yield* Fiber.join(first)).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(28_999));
        expect((yield* worker.flags(token)).status).toBe(200);
        expect(worker.postgres.queries).toBe(1);
        yield* TestClock.adjust(Duration.millis(1));
        const second = yield* Effect.forkChild(worker.flags(token));
        yield* queried(worker.postgres, 2);
        yield* oneSecond;
        expect((yield* Fiber.join(second)).status).toBe(200);
        expect(worker.postgres.queries).toBe(2);
      }),
  );

  cache.effect("a replay lookup fills the token cache that capture reads", () =>
    Effect.gen(function* () {
      const token = "phc_replay";
      const digest = yield* digestOf(token);
      const worker = isolate(
        TOKEN_CACHE_LIMITS,
        rows([{ ...projectRow(digest, 12), erased: [] }]),
      );
      const recording = yield* worker.authority.readRecording(
        worker.fake,
        digest,
        ["s-1"],
      );
      expect(recording.row?.id).toBe(12);
      expect((yield* worker.capture(token, "after replay")).status).toBe(200);
      expect(sentEvents(worker.sent)).toEqual([["after replay", 12]]);
      expect(worker.postgres.queries).toBe(1);
    }),
  );
});
