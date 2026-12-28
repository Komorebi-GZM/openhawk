import { Clock, Effect } from "effect";

import { FoldResult } from "./fold-runner.ts";

export const overlapGuard = () => {
  let running = false;
  return (run: () => Promise<FoldResult>): Promise<FoldResult> => {
    if (running) {
      return Promise.resolve(FoldResult.Overlapped());
    }
    running = true;
    return Promise.resolve()
      .then(run)
      .finally(() => {
        running = false;
      });
  };
};

const WAKE_EVERY_MS = 2000;
const WAKE_AFTER_FAILURE_MS = 60_000;

export const pacedWake = (tick: Effect.Effect<FoldResult>) => {
  let nextAt = 0;
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now >= nextAt) {
      nextAt = now + WAKE_EVERY_MS;
      if (FoldResult.$is("Failed")(yield* tick)) {
        nextAt = (yield* Clock.currentTimeMillis) + WAKE_AFTER_FAILURE_MS;
      }
    }
  });
};
