import { Clock, Effect, Layer, Option, Schedule } from "effect";
import type { HttpClient } from "effect/http";
import { FetchHttpClient } from "effect/http";

import {
  LakeResponseCap,
  LakeResponseTooLarge,
  runLakeQuery,
} from "../../cloud/lake/lake-sql.ts";
import { readyLake } from "../../cloud/lake/lake.ts";
import type { LakeEnv, LakeResources } from "../../cloud/lake/lake.ts";
import { failedGuard } from "../../server/hawkql/compile/guard.ts";
import { R2_SQL } from "../../server/hawkql/engines/r2-sql.ts";
import {
  DEFAULT_RESULT_BYTES,
  EventQuery,
  QueryRefused,
  QueryResultTooLarge,
  QueryUnavailable,
  QueryUnprocessable,
  ReadDeadline,
} from "../../server/storage/event-query.ts";
import { cloudflareLakeSetup } from "./lake.ts";

type LakeFailure = Effect.Error<ReturnType<typeof runLakeQuery>>;

const SCAN_BUDGET_EXCEEDED =
  "This query would scan too much data. Choose a shorter time range, count one distinct thing per query, or leave out OVER () across all events.";
const SCAN_BUDGET_CODE = 40_015;
const UNPROCESSABLE_CODE = 60_104;
const INVALID_QUERY_CODE = 40_004;
const SAME_NAME =
  /\bduplicate (?:un)?qualified field name\b|\brequire unique expression names\b/u;
const TOO_LONG =
  /\b(?:query|sql|statement|request|body)\b.*\b(?:too (?:long|large|big)|(?:exceeds?|over)\b.*\b(?:length|size|bytes|characters))/iu;

const failureOf = (error: LakeFailure) => {
  if (error instanceof LakeResponseTooLarge) {
    return new QueryResultTooLarge({ limit: error.limit });
  }
  if (
    error.codes?.includes(SCAN_BUDGET_CODE) === true ||
    (error.status === 422 && error.message.startsWith("scan budget exceeded"))
  ) {
    return new QueryRefused({
      message: SCAN_BUDGET_EXCEEDED,
      tooMuchData: true,
    });
  }
  if (
    error.status === 400 &&
    error.codes?.includes(INVALID_QUERY_CODE) === true &&
    SAME_NAME.test(error.message)
  ) {
    return new QueryRefused({
      message:
        "R2 SQL can't run this query, because two of its columns come out with the same name inside. Leave one of them out, or ask for them in two queries.",
    });
  }
  if (error.status === 413 || TOO_LONG.test(error.message)) {
    return new QueryRefused({
      message:
        "This query is too long once compiled. Use fewer columns, conditions or date properties.",
    });
  }
  const guard = failedGuard(error.message);
  if (guard !== undefined) {
    return new QueryRefused({ message: guard });
  }
  return error.codes?.includes(UNPROCESSABLE_CODE) === true
    ? new QueryUnprocessable({ cause: error })
    : new QueryUnavailable({ cause: error });
};

const RETRY_MS = 5000;

const retryRefused = <Value, Failure, Requirements>(
  read: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const deadline = yield* ReadDeadline;
    return yield* Effect.retry(read, {
      schedule: Schedule.recurs(1),
      while: (error) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const tookMs = now - started;
          if (
            !(error instanceof QueryUnprocessable) ||
            tookMs > RETRY_MS ||
            deadline - now < RETRY_MS
          ) {
            return false;
          }
          yield* Effect.logWarning(
            "R2 SQL refused a read, so it is sent once more",
            { tookMs },
          );
          return true;
        }),
    });
  });

export const basinEventQuery = (
  lake: Option.Option<LakeResources>,
  http: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
) =>
  EventQuery.of({
    engine: R2_SQL,
    run: (sql, maxBytes = DEFAULT_RESULT_BYTES) =>
      Option.match(lake, {
        onNone: () =>
          Effect.fail(
            new QueryUnavailable({ cause: new Error("No lake is configured") }),
          ),
        onSome: (resources) =>
          Effect.flatMap(Layer.build(http), (client) =>
            Effect.provideContext(runLakeQuery(resources, sql), client),
          ).pipe(
            Effect.scoped,
            Effect.mapBoth({
              onSuccess: ({ columns, types, rows }) => ({
                columns,
                types,
                rows,
              }),
              onFailure: failureOf,
            }),
            retryRefused,
            Effect.provideService(LakeResponseCap, Option.some(maxBytes)),
            Effect.withSpan("hawkql.r2_sql"),
          ),
      }),
  });

export const cloudflareEventQuery = (env: LakeEnv) =>
  basinEventQuery(readyLake(cloudflareLakeSetup(env)));
