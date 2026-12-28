import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { runScheduled } from "./scheduled.ts";

describe("the scheduled run", () => {
  it.effect(
    "purges deleted projects even when retention fails, then reports the failure",
    () =>
      Effect.gen(function* test() {
        let purged = false;
        const exit = yield* Effect.exit(
          runScheduled(
            Effect.die(new Error("retention broke")),
            Effect.sync(() => {
              purged = true;
              return { projects: 0, rows: 0, objects: 0 };
            }),
          ),
        );
        expect(purged).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
  );
});
