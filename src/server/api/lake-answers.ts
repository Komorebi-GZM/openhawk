import { Effect } from "effect";

import type { LakeReadFailure } from "../storage/basin-reader.ts";
import { amended, ApiError, validationError } from "./errors.ts";

export const RESULT_TOO_LARGE = "result_too_large";
const VISIBILITY_RETRY_SECONDS = 5;

export const atCapacity = (detail: string, cause?: unknown) =>
  new ApiError({
    status: 503,
    type: "server_error",
    code: "clickhouse_at_capacity",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

export const resultTooLarge = (limit: number) =>
  new ApiError({
    status: 422,
    type: "validation_error",
    code: RESULT_TOO_LARGE,
    attr: "query",
    detail: `The query result is larger than ${limit} bytes. Aggregate, select fewer columns, or add a LIMIT.`,
  });

const queryFailed = (failure: LakeReadFailure) =>
  Effect.fail(atCapacity("Basin query failed", failure));

type LakeAnswers = {
  readonly [Tag in LakeReadFailure["_tag"]]: (
    failure: Extract<LakeReadFailure, { readonly _tag: Tag }>,
  ) => Effect.Effect<never, ApiError>;
};

export const LAKE_ANSWERS: LakeAnswers = {
  EventsUnavailable: (failure) =>
    Effect.fail(atCapacity(failure.detail, failure)),
  VisibilityChanged: () =>
    Effect.fail(
      amended(atCapacity("Visibility changed during read"), {
        retryAfterSeconds: VISIBILITY_RETRY_SECONDS,
      }),
    ),
  QueryResultTooLarge: ({ limit }) => Effect.fail(resultTooLarge(limit)),
  QueryRefused: (failure) =>
    failure.tooMuchData === true
      ? Effect.fail(
          validationError(
            "too_much_data",
            "This covers too much data to read. Choose a shorter date range.",
          ),
        )
      : queryFailed(failure),
  QueryUnprocessable: (cause) =>
    Effect.fail(
      new ApiError({
        status: 503,
        type: "server_error",
        code: "read_unprocessable",
        detail:
          "This couldn't be loaded. Choose a shorter date range, or try again in a moment.",
        cause,
      }),
    ),
  QueryUnavailable: queryFailed,
};

export const SQL_ANSWERS: LakeAnswers = {
  ...LAKE_ANSWERS,
  QueryRefused: ({ message }) =>
    Effect.fail(
      new ApiError({
        status: 400,
        type: "validation_error",
        code: "query_unsupported",
        attr: "query",
        detail: message,
      }),
    ),
  QueryUnprocessable: queryFailed,
};
