import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { r2CatalogUpkeep } from "../../stacks/cloudflare/lake-upkeep.ts";
import type { Account } from "../testing/cloudflare-catalog.ts";
import {
  behind,
  cloudDefaults,
  cloudflare,
  eventsOf,
  lake,
  maintain,
} from "../testing/cloudflare-catalog.ts";
import type { FoldLag } from "./fold-lag.ts";
import { whileRunning } from "./lake-housekeeping.ts";
import { EXPIRATION_GUARD, ensureLakeMaintenance } from "./lake-maintenance.ts";
import type { RunEnded } from "./single-run.ts";
import { singleRun } from "./single-run.ts";

const SKIPPED = { overlap: true };
const RAN = { overlap: false };

const maintaining =
  (account: Account, lag: FoldLag) =>
  (stillRunning: Effect.Effect<void, RunEnded>) =>
    Effect.flatMap(r2CatalogUpkeep(lake), (upkeep) =>
      ensureLakeMaintenance(
        whileRunning(upkeep, stillRunning),
        lag,
        EXPIRATION_GUARD,
      ),
    ).pipe(Effect.provide(cloudflare(account)));

describe("a single run", () => {
  it.effect("does one run's work when two overlap", () =>
    Effect.gen(function* () {
      const run = singleRun(Effect.void);
      const release = yield* Deferred.make<true>();
      let worked = 0;
      const work = () =>
        Effect.andThen(
          Effect.sync(() => {
            worked += 1;
          }),
          Deferred.await(release),
        );
      const first = yield* Effect.forkChild(run(work));
      yield* Effect.yieldNow;
      expect(yield* run(work)).toEqual(SKIPPED);
      yield* Deferred.succeed(release, true);
      expect(yield* Fiber.join(first)).toEqual(RAN);
      expect(worked).toBe(1);
      expect(yield* run(work)).toEqual(RAN);
      expect(worked).toBe(2);
    }),
  );

  it.effect.each([
    ["fails", Effect.fail("boom")],
    ["crashes", Effect.die(new Error("boom"))],
    ["is interrupted", Effect.interrupt],
  ] as const)("lets the next run start after one %s", ([, ending]) =>
    Effect.gen(function* () {
      const run = singleRun(Effect.void);
      yield* Effect.exit(run(() => ending));
      expect(yield* run(() => Effect.void)).toEqual(RAN);
    }),
  );

  it.effect("stops a run after 14 minutes", () =>
    Effect.gen(function* () {
      const run = singleRun(Effect.void);
      const stuck = yield* Effect.forkChild(
        Effect.flip(run(() => Effect.never)),
      );
      yield* TestClock.adjust("13 minutes");
      expect(yield* run(() => Effect.void)).toEqual(SKIPPED);
      yield* TestClock.adjust("1 minute");
      expect((yield* Fiber.join(stuck)).message).toContain("14m");
      expect(yield* run(() => Effect.void)).toEqual(RAN);
    }),
  );

  it.effect(
    "keeps a newer hold when a slow run that can't be stopped would turn expiration back on",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        const run = singleRun(Effect.void);
        const resume = yield* Deferred.make<true>();
        const slow = yield* Effect.forkChild(
          Effect.exit(
            run((stillRunning) =>
              Effect.uninterruptible(
                Effect.andThen(
                  Deferred.await(resume),
                  maintaining(account, behind(1))(stillRunning),
                ),
              ),
            ),
          ),
        );
        yield* TestClock.adjust("14 minutes");
        expect(yield* run(() => Effect.void)).toEqual(SKIPPED);
        yield* TestClock.adjust("1 minute");
        const release = yield* Deferred.make<true>();
        const newer = yield* Effect.forkChild(
          run((stillRunning) =>
            Effect.andThen(
              maintaining(account, { kind: "unread", reason: "no cursor" })(
                stillRunning,
              ),
              Deferred.await(release),
            ),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(eventsOf(account)?.snapshot_expiration?.state).toBe("disabled");
        account.writes = 0;
        yield* Deferred.succeed(resume, true);
        yield* Fiber.join(slow);
        expect(account.writes).toBe(0);
        expect(eventsOf(account)?.snapshot_expiration?.state).toBe("disabled");
        expect(yield* run(() => Effect.void)).toEqual(SKIPPED);
        yield* Deferred.succeed(release, true);
        expect(yield* Fiber.join(newer)).toEqual(RAN);
      }),
  );

  it.effect("changes nothing when its object can't record progress", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      yield* maintain(account);
      account.writes = 0;
      const run = singleRun(Effect.die(new Error("the object was replaced")));
      yield* Effect.exit(run(maintaining(account, behind(30))));
      expect(account.writes).toBe(0);
    }),
  );
});
