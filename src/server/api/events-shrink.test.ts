import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";

import {
  QueryResultTooLarge,
  QueryUnavailable,
} from "../storage/event-query.ts";
import { shrinkingPage } from "./shrinking-page.ts";

const tooLarge = new QueryResultTooLarge({ limit: 10 });

describe("an events page over the lake byte cap", () => {
  it.effect("is read again with half the rows until it fits", () =>
    Effect.gen(function* () {
      const asked: number[] = [];
      const page = yield* shrinkingPage(100, (size) => {
        asked.push(size);
        return size > 20 ? Effect.fail(tooLarge) : Effect.succeed(size);
      });
      expect(asked).toEqual([100, 50, 25, 13]);
      expect(page).toEqual({ size: 13, rows: 13 });
    }),
  );

  it.effect("fails once a single row is still too large", () =>
    Effect.gen(function* () {
      const asked: number[] = [];
      const result = yield* Effect.result(
        shrinkingPage(4, (size) => {
          asked.push(size);
          return Effect.fail(tooLarge);
        }),
      );
      expect(asked).toEqual([4, 2, 1]);
      expect(Result.isFailure(result) && result.failure).toBe(tooLarge);
    }),
  );

  it.effect("does not retry other failures", () =>
    Effect.gen(function* () {
      const unavailable = new QueryUnavailable({ cause: "down" });
      const asked: number[] = [];
      const result = yield* Effect.result(
        shrinkingPage(100, (size) => {
          asked.push(size);
          return Effect.fail(unavailable);
        }),
      );
      expect(asked).toEqual([100]);
      expect(Result.isFailure(result) && result.failure).toBe(unavailable);
    }),
  );
});
