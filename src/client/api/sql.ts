import type { Duration } from "effect";
import { Effect, Schedule, Semaphore } from "effect";

import type { SqlResult as SqlResultSchema } from "@/server/api/api-schemas";
import type { HogQLQuery } from "@/server/api/request-bodies";
import { MAX_ROWS } from "@/shared/query-rows";

import { queryFamily } from "./atoms.ts";
import { runQuery } from "./query.ts";
import type { Api } from "./request.ts";
import { isApiError, statusOf } from "./request.ts";

export type SqlResult = typeof SqlResultSchema.Type;

const MAX_RUNNING = 3;
const RETRIES = 3;
const BACKOFF_MS = 400;

const running = Semaphore.makeUnsafe(MAX_RUNNING);

const throttled = (error: unknown): boolean => statusOf(error) === 429;

export const retryThrottled = <Value, Failure, Requires>(
  call: Effect.Effect<Value, Failure, Requires>,
): Effect.Effect<Value, Failure, Requires> =>
  Effect.retry(call, {
    schedule: Schedule.exponential(BACKOFF_MS),
    times: RETRIES,
    while: throttled,
  });

export const runSql = (
  projectId: number,
  query: string,
  limit?: number,
  settings: Omit<HogQLQuery, "kind" | "query" | "limit"> = {},
): Effect.Effect<SqlResult, unknown, Api> =>
  running.withPermits(1)(
    retryThrottled(
      runQuery(
        projectId,
        {
          kind: "HogQLQuery",
          query,
          ...(limit === undefined ? {} : { limit }),
          ...settings,
        },
        (answer): answer is SqlResult => "query" in answer,
      ),
    ),
  );

export const sqlAtom = queryFamily(
  ({
    projectId,
    query,
    limit,
  }: {
    readonly projectId: number;
    readonly query: string;
    readonly limit: number;
  }) => runSql(projectId, query, limit),
);

export interface TimedSqlResult {
  readonly result: SqlResult;
  readonly elapsed: Duration.Duration;
}

export const timedSqlAtom = queryFamily(
  ({
    projectId,
    query,
    limit,
  }: {
    readonly projectId: number;
    readonly query: string;
    readonly limit: number;
  }): Effect.Effect<TimedSqlResult, unknown, Api> =>
    Effect.map(
      Effect.timed(runSql(projectId, query, limit)),
      ([elapsed, result]) => ({ result, elapsed }),
    ),
);

const uniqueNames = (columns: readonly string[]): readonly string[] => {
  const used = new Set(columns);
  return columns.map((column, at) => {
    if (columns.indexOf(column) === at) {
      return column;
    }
    let copy = 2;
    while (used.has(`${column} (${copy})`)) {
      copy += 1;
    }
    const name = `${column} (${copy})`;
    used.add(name);
    return name;
  });
};

export const rowsOf = ({
  columns,
  results,
}: Pick<SqlResult, "columns" | "results">): readonly Readonly<
  Record<string, unknown>
>[] => {
  const names = uniqueNames(columns);
  return results.map((row) =>
    Object.fromEntries(names.map((name, at) => [name, row[at]])),
  );
};

export const isCut = ({ hasMore, results }: SqlResult): boolean =>
  hasMore === true || results.length >= MAX_ROWS;

export const isSqlBusy = (error: unknown): boolean =>
  isApiError(error) && error.code === "clickhouse_at_capacity";

// HawkQL decodes `\` escapes inside quotes: write `\\` and `''`.
export const sqlLiteral = (text: string): string =>
  `'${text.replaceAll("\\", String.raw`\\`).replaceAll("'", "''")}'`;
