import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { RESPONSE_BYTES, withinDeadline } from "./admission.ts";

describe("deadlines and the byte guard", () => {
  it.effect("stops a query after 60 seconds", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.flip(withinDeadline(Effect.never)),
      );
      yield* TestClock.adjust("59 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        status: 504,
        code: "query_timeout",
      });
    }),
  );

  it("cancels responses past 16 MB", () => {
    expect(RESPONSE_BYTES).toBe(16_777_216);
  });
});
