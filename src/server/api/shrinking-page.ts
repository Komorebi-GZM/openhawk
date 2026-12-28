import { Effect, Result } from "effect";

import { QueryResultTooLarge } from "../storage/event-query.ts";
import { ApiError } from "./errors.ts";
import { RESULT_TOO_LARGE } from "./lake-answers.ts";

const isTooLarge = (failure: unknown) =>
  failure instanceof QueryResultTooLarge ||
  (failure instanceof ApiError && failure.code === RESULT_TOO_LARGE);

export const shrinkingPage = <Rows, Failure, Needs>(
  limit: number,
  read: (size: number) => Effect.Effect<Rows, Failure, Needs>,
) =>
  Effect.gen(function* () {
    let size = limit;
    for (;;) {
      const found = yield* Effect.result(read(size));
      if (Result.isSuccess(found)) {
        return { size, rows: found.success };
      }
      if (!isTooLarge(found.failure) || size <= 1) {
        return yield* Effect.fail(found.failure);
      }
      size = Math.ceil(size / 2);
    }
  });
