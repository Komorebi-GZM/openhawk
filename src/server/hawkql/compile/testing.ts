import { Result } from "effect";

import { R2_SQL } from "../engines/r2-sql.ts";
import { HawkQLError } from "../errors.ts";
import type { CompileEnv } from "./context.ts";
import type { Compiled } from "./index.ts";
import { compile, EMPTY_LAYOUT } from "./index.ts";

export const ENV: CompileEnv = {
  engine: R2_SQL,
  projectId: 7,
  tier: "user",
  timezone: "UTC",
  weekStart: 0,
  now: "2026-12-15T12:00:00.000000Z",
  layout: {
    ...EMPTY_LAYOUT,
    groupTypes: ["organization", "team"],
  },
  defaultLimit: 100,
};

export const compiled = (
  query: string,
  env: Partial<CompileEnv> = {},
): Compiled => Result.getOrThrow(compile(query, { ...ENV, ...env }));

export const sqlOf = (query: string, env: Partial<CompileEnv> = {}): string =>
  compiled(query, env).sql;

export const rejection = (
  query: string,
  env: Partial<CompileEnv> = {},
): string => {
  const error = Result.getOrThrow(
    Result.flip(compile(query, { ...ENV, ...env })),
  );
  if (error instanceof HawkQLError && error.status === 400) {
    return error.code;
  }
  throw error;
};

export const withScope = (sql: string, projectId = ENV.projectId): string => {
  const scope = `WITH openhawk_scoped_events AS (SELECT * FROM events WHERE project_id = ${projectId})`;
  return sql.startsWith("WITH ")
    ? `${scope}, ${sql.slice(5)}`
    : `${scope} ${sql}`;
};
