import { PgClient } from "@effect/sql-pg";
import { Effect, Predicate } from "effect";
import { ConnectionError } from "effect/sql/SqlError";
import type { SqlError } from "effect/sql/SqlError";

import { UnreadablePattern } from "./failure.ts";

export const Sql = PgClient.PgClient;
export type Sql = PgClient.PgClient;

export const storableText = (text: string): string =>
  text.toWellFormed().replaceAll("\u0000", "\uFFFD");

export const likePattern = (text: string): string =>
  `%${text.replaceAll(/[\\%_]/gu, String.raw`\$&`)}%`;

export const json = (rows: readonly object[]): string => JSON.stringify(rows);

export const postgresErrorOf = (error: unknown): unknown =>
  error instanceof Error && error.cause !== undefined
    ? postgresErrorOf(error.cause)
    : error;

export const sqlStateOf = (error: unknown): string => {
  const postgres = postgresErrorOf(error);
  return Predicate.hasProperty(postgres, "code") &&
    typeof postgres.code === "string"
    ? postgres.code
    : "no SQLSTATE";
};

const CONNECTION_EXCEPTION_CLASS = "08";
const INSUFFICIENT_RESOURCES_CLASS = "53";
const CONNECTION_LOST = /^(?:57P0[123]|ECONNREFUSED|ECONNRESET)$/u;
const SOCKET_CLOSED = /^PgConnection: Connection closed(?: during startup)?$/u;
const HYPERDRIVE_ERROR = "58000";
const HYPERDRIVE_TRANSIENT = [
  "Internal error",
  "Server connection attempt failed: connection_refused",
];
const HYPERDRIVE_POOL_FULL = ["Failed to acquire a connection from the pool"];
const INVALID_REGULAR_EXPRESSION = "2201B";

const isFromHyperdrive = (error: SqlError, texts: readonly string[]) => {
  const origin = postgresErrorOf(error);
  return (
    sqlStateOf(error) === HYPERDRIVE_ERROR &&
    origin instanceof Error &&
    texts.some((text) => origin.message.startsWith(text))
  );
};

export const isRetryablePg = (error: SqlError): boolean => {
  const code = sqlStateOf(error);
  return (
    code.startsWith(CONNECTION_EXCEPTION_CLASS) ||
    CONNECTION_LOST.test(code) ||
    isFromHyperdrive(error, HYPERDRIVE_TRANSIENT) ||
    (error.reason instanceof ConnectionError &&
      SOCKET_CLOSED.test(error.reason.message))
  );
};

export const refusalPg = (error: SqlError) => {
  const code = sqlStateOf(error);
  return code.startsWith(INSUFFICIENT_RESOURCES_CLASS) ||
    isFromHyperdrive(error, HYPERDRIVE_POOL_FULL)
    ? code
    : null;
};

export const orUnreadablePattern = <Value, Failure, Requires>(
  query: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.mapError(query, (error) =>
    sqlStateOf(error) === INVALID_REGULAR_EXPRESSION
      ? new UnreadablePattern()
      : error,
  );
