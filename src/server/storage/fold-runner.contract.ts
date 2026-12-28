import { expect, it } from "@effect/vitest";
import { Data, Effect, Fiber } from "effect";
import type { Scope } from "effect";

import { FoldResult, FoldUnavailable } from "./fold-runner.ts";
import type { FoldRunner } from "./fold-runner.ts";

export type FoldAnswer = FoldResult | "crash";

export interface FoldRun {
  readonly by: "tick" | "wake" | "housekeep" | "housekeep-write";
  readonly start: number;
  readonly end: number | undefined;
}

export interface FoldProbe {
  readonly answer: (answers: readonly FoldAnswer[]) => Effect.Effect<void>;
  readonly hold: Effect.Effect<Effect.Effect<void>>;
  readonly runs: Effect.Effect<readonly FoldRun[]>;
  readonly busiest: Effect.Effect<number>;
}

export interface FoldRunnerUnderTest {
  readonly open: Effect.Effect<
    {
      readonly runner: FoldRunner["Service"];
      readonly other: FoldRunner["Service"];
      readonly probe: FoldProbe;
    },
    never,
    Scope.Scope
  >;
}

const WAKE_EVERY_MS = 2000;
const SLACK_MS = 1000;

class FoldsNotSeen extends Data.TaggedError("FoldsNotSeen")<{
  readonly message: string;
}> {}

const until = (
  probe: FoldProbe,
  done: (runs: readonly FoldRun[]) => boolean,
  withinMs: number,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const runs = yield* probe.runs;
      if (done(runs)) {
        return runs;
      }
      if (Date.now() > deadline) {
        return yield* Effect.fail(
          new FoldsNotSeen({
            message: `the folds seen were ${JSON.stringify(runs)}`,
          }),
        );
      }
      yield* Effect.sleep(20);
    }
  });

export const foldRunnerContract = (under: FoldRunnerUnderTest) => {
  const test = (
    name: string,
    body: (
      opened: Effect.Success<FoldRunnerUnderTest["open"]>,
    ) => Effect.Effect<void, unknown>,
  ) => {
    it.live(
      name,
      () => Effect.scoped(Effect.flatMap(under.open, body)),
      60_000,
    );
  };

  test("a tick folds once and answers with the fold's result", ({
    runner,
    probe,
  }) =>
    Effect.gen(function* () {
      yield* probe.answer([
        FoldResult.Folded({}),
        FoldResult.Failed({ error: "boom" }),
      ]);
      expect(yield* runner.tick).toEqual(FoldResult.Folded({}));
      expect(yield* runner.tick).toEqual(FoldResult.Failed({ error: "boom" }));
      expect((yield* probe.runs).map(({ by }) => by)).toEqual(["tick", "tick"]);
    }));

  test("a tick that finds a fold running is skipped, and the next tick runs", ({
    runner,
    probe,
  }) =>
    Effect.gen(function* () {
      const release = yield* probe.hold;
      const first = yield* Effect.forkChild(runner.tick);
      yield* until(probe, (runs) => runs.length === 1, 5000);
      expect(yield* runner.tick).toEqual(FoldResult.Overlapped());
      yield* release;
      expect(yield* Fiber.join(first)).toEqual(FoldResult.Folded({}));
      expect(yield* runner.tick).toEqual(FoldResult.Folded({}));
      expect((yield* probe.runs).length).toBe(2);
      expect(yield* probe.busiest).toBe(1);
    }));

  test("a wake folds soon, without any tick, and only once", ({
    runner,
    probe,
  }) =>
    Effect.gen(function* () {
      const woken = Date.now();
      yield* runner.wake;
      const runs = yield* until(probe, (seen) => seen.length > 0, 10_000);
      expect(runs[0]?.start ?? Infinity).toBeLessThan(woken + SLACK_MS);
      yield* Effect.sleep(WAKE_EVERY_MS * 2);
      expect((yield* probe.runs).map(({ by }) => by)).toEqual(["wake"]);
    }));

  test("wakes from many pages fold at most every two seconds", ({
    runner,
    other,
    probe,
  }) =>
    Effect.gen(function* () {
      const until5s = Date.now() + 5000;
      while (Date.now() < until5s) {
        yield* Effect.all([runner.wake, other.wake, runner.wake], {
          concurrency: "unbounded",
        });
        yield* Effect.sleep(100);
      }
      const runs = yield* until(
        probe,
        (seen) => seen.every((run) => run.end !== undefined),
        5000,
      );
      expect(runs.length).toBe(3);
      for (const [index, run] of runs.slice(1).entries()) {
        expect(run.start - (runs[index]?.start ?? 0)).toBeGreaterThanOrEqual(
          WAKE_EVERY_MS - 100,
        );
      }
    }));

  test("after a woken fold fails, wakes leave the next folds to ticks", ({
    runner,
    probe,
  }) =>
    Effect.gen(function* () {
      yield* probe.answer([FoldResult.Failed({ error: "boom" })]);
      yield* runner.wake;
      yield* until(probe, (runs) => runs[0]?.end !== undefined, 10_000);
      yield* Effect.sleep(WAKE_EVERY_MS + SLACK_MS);
      yield* runner.wake;
      yield* Effect.sleep(SLACK_MS);
      expect((yield* probe.runs).length).toBe(1);
      expect(yield* runner.tick).toEqual(FoldResult.Folded({}));
      expect((yield* probe.runs).length).toBe(2);
    }));

  test("a wake while a tick folds starts no second fold", ({
    runner,
    other,
    probe,
  }) =>
    Effect.gen(function* () {
      const release = yield* probe.hold;
      const tick = yield* Effect.forkChild(runner.tick);
      yield* until(probe, (runs) => runs.length === 1, 5000);
      yield* other.wake;
      yield* Effect.sleep(SLACK_MS);
      expect((yield* probe.runs).length).toBe(1);
      yield* release;
      expect(yield* Fiber.join(tick)).toEqual(FoldResult.Folded({}));
      expect(yield* probe.busiest).toBe(1);
    }));

  test("a tick while a woken fold runs is skipped", ({ runner, probe }) =>
    Effect.gen(function* () {
      const release = yield* probe.hold;
      yield* runner.wake;
      yield* until(probe, (runs) => runs.length === 1, 10_000);
      expect(yield* runner.tick).toEqual(FoldResult.Overlapped());
      yield* release;
      yield* until(probe, (runs) => runs[0]?.end !== undefined, 5000);
      expect(yield* probe.busiest).toBe(1);
    }));

  test("two runners on the same lake never fold at the same time", ({
    runner,
    other,
    probe,
  }) =>
    Effect.gen(function* () {
      yield* probe.answer([FoldResult.Failed({ error: "boom" })]);
      const release = yield* probe.hold;
      const first = yield* Effect.forkChild(runner.tick);
      yield* until(probe, (runs) => runs.length === 1, 5000);
      expect(yield* other.tick).toEqual(FoldResult.Overlapped());
      yield* release;
      expect(yield* Fiber.join(first)).toEqual(
        FoldResult.Failed({ error: "boom" }),
      );
      expect(yield* other.tick).toEqual(FoldResult.Folded({}));
      expect(yield* runner.tick).toEqual(FoldResult.Folded({}));
      expect((yield* probe.runs).length).toBe(3);
      expect(yield* probe.busiest).toBe(1);
    }));

  test("a fold that crashes makes the tick fail as unavailable", ({
    runner,
    probe,
  }) =>
    Effect.gen(function* () {
      yield* probe.answer(["crash"]);
      const failed = yield* Effect.flip(runner.tick);
      expect(failed).toBeInstanceOf(FoldUnavailable);
      expect(yield* runner.tick).toEqual(FoldResult.Folded({}));
    }));
};
