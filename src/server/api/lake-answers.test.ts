import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { LakeQueryError } from "../../cloud/lake/lake-sql.ts";
import { internal } from "../hawkql/errors.ts";
import { safeFailure } from "../http/server-errors.ts";
import { EventsUnavailable } from "../storage/basin-reader.ts";
import {
  QueryUnavailable,
  QueryUnprocessable,
} from "../storage/event-query.ts";
import { LAKE_ANSWERS, SQL_ANSWERS } from "./lake-answers.ts";

const EMAIL = "alice@example.com";
const refused = new LakeQueryError({
  status: 400,
  message: `cannot cast '${EMAIL}' to BIGINT`,
  codes: [40_003],
});

it.effect.each([
  [
    LAKE_ANSWERS.QueryUnavailable(new QueryUnavailable({ cause: refused })),
    "ApiError.clickhouse_at_capacity.QueryUnavailable.LakeQueryError",
    "R2 SQL 400 40003",
  ],
  [
    SQL_ANSWERS.QueryUnavailable(new QueryUnavailable({ cause: refused })),
    "ApiError.clickhouse_at_capacity.QueryUnavailable.LakeQueryError",
    "R2 SQL 400 40003",
  ],
  [
    LAKE_ANSWERS.QueryUnprocessable(new QueryUnprocessable({ cause: refused })),
    "ApiError.read_unprocessable.QueryUnprocessable.LakeQueryError",
    "R2 SQL 400 40003",
  ],
  [
    LAKE_ANSWERS.EventsUnavailable(
      new EventsUnavailable({
        detail: "Basin visibility check unavailable",
        cause: internal("Missing visibility state"),
      }),
    ),
    "ApiError.clickhouse_at_capacity.EventsUnavailable.HawkQLInternalError",
    "Missing visibility state",
  ],
] as const)("logs why a lake read failed as %s", ([answer, reason, error]) =>
  Effect.gen(function* () {
    expect(safeFailure(yield* Effect.flip(answer))).toEqual({ reason, error });
  }),
);
