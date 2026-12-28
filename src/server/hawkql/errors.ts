import { Data, Result } from "effect";

export interface Position {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
}

export class HawkQLError extends Data.TaggedError("HawkQLError")<{
  readonly status: 400 | 403 | 422 | 429 | 503 | 504;
  readonly code: string;
  readonly message: string;
  readonly position?: Position;
  readonly cause?: unknown;
}> {}

export const invalidQuery = (
  code: string,
  message: string,
  position?: Position,
): HawkQLError =>
  position === undefined
    ? new HawkQLError({ status: 400, code, message })
    : new HawkQLError({ status: 400, code, message, position });

export const strayInterval = (): HawkQLError =>
  invalidQuery(
    "unsupported_syntax",
    "An interval can only be added to a date or taken from one where it is written, as in timestamp + toIntervalDay(1).",
  );

export const overBytes = (maxSqlBytes: number): HawkQLError =>
  invalidQuery(
    "too_complex",
    `The query compiles to more than ${maxSqlBytes} bytes of SQL.`,
  );

export const withinBytes = (sql: string, maxSqlBytes: number): string => {
  if (sql.length > maxSqlBytes) {
    throw overBytes(maxSqlBytes);
  }
  return sql;
};

export class HawkQLInternalError extends Data.TaggedError(
  "HawkQLInternalError",
)<{
  readonly message: string;
  readonly logText?: string;
  readonly cause?: unknown;
}> {}

export const internal = (logText: string): HawkQLInternalError =>
  new HawkQLInternalError({ message: logText, logText });

const thrownAt = (cause: unknown) =>
  cause instanceof Error
    ? cause.stack?.replace(cause.message, "").split("\n")[1]?.trim()
    : undefined;

export const catching =
  <Args extends readonly unknown[], Value>(run: (...args: Args) => Value) =>
  (...args: Args) =>
    Result.try({
      try: () => run(...args),
      catch: (cause) =>
        cause instanceof HawkQLError || cause instanceof HawkQLInternalError
          ? cause
          : new HawkQLInternalError({
              message: String(cause),
              logText: thrownAt(cause) ?? "not an Error",
              cause,
            }),
    });

export const tooComplex = (): never => {
  throw invalidQuery(
    "too_complex",
    "The query expands to too much SQL; simplify repeated aliases or nesting.",
  );
};
