import type {
  DuckDBConnection,
  DuckDBType,
  DuckDBValue,
} from "@duckdb/node-api";
import {
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBInstance,
  DuckDBListValue,
  DuckDBTimestampNanosecondsValue,
  DuckDBTimestampValue,
  DuckDBTypeId,
  StatementType,
} from "@duckdb/node-api";
import { Effect, Layer, Schedule } from "effect";

import { failedGuard } from "../hawkql/compile/guard.ts";
import { duckDb } from "../hawkql/engines/duckdb.ts";
import type { Engine } from "../hawkql/printer.ts";
import type { QueryRows } from "../storage/event-query.ts";
import {
  DEFAULT_RESULT_BYTES,
  EventQuery,
  QueryRefused,
  QueryResultTooLarge,
  QueryUnavailable,
} from "../storage/event-query.ts";

const TYPE_NAMES: ReadonlyMap<DuckDBTypeId, string> = new Map([
  [DuckDBTypeId.BOOLEAN, "bool"],
  [DuckDBTypeId.INTEGER, "int64"],
  [DuckDBTypeId.BIGINT, "int64"],
  [DuckDBTypeId.HUGEINT, "int64"],
  [DuckDBTypeId.DECIMAL, "float64"],
  [DuckDBTypeId.DOUBLE, "float64"],
  [DuckDBTypeId.VARCHAR, "string"],
  [DuckDBTypeId.DATE, "date"],
  [DuckDBTypeId.TIMESTAMP, "timestamp"],
  [DuckDBTypeId.TIMESTAMP_NS, "timestamp"],
]);

// https://github.com/google/re2/blob/2024-07-02/re2/regexp.cc#L493-L509
const INVALID_REGEX =
  /^Invalid Input Error: (?<reason>(?:invalid (?:escape sequence|character class|repetition size|perl operator|named capture group|UTF-8)|missing [\])]|unexpected \)|trailing \\|no argument for repetition operator|bad repetition operator).*)/u;

const failureOf = (cause: unknown) => {
  const text = cause instanceof Error ? cause.message : "";
  const guard = failedGuard(text);
  if (guard !== undefined) {
    return new QueryRefused({ message: guard });
  }
  const reason = INVALID_REGEX.exec(text)?.groups?.["reason"];
  return reason === undefined
    ? new QueryUnavailable({ cause })
    : new QueryRefused({ message: `Invalid regular expression: ${reason}` });
};

const typeName = ({ typeId }: DuckDBType) =>
  TYPE_NAMES.get(typeId) ?? "unknown";

const instantOf = (nanos: bigint) => {
  const rest = ((nanos % 1_000_000n) + 1_000_000n) % 1_000_000n;
  const millis = Number((nanos - rest) / 1_000_000n);
  return `${new Date(millis).toISOString().slice(0, 23)}${String(rest).padStart(6, "0")}Z`;
};

type JsonValue = boolean | number | string | null | readonly JsonValue[];

const jsonValue = (value: DuckDBValue): JsonValue => {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : String(value);
  }
  if (typeof value === "number") {
    return value;
  }
  if (value instanceof DuckDBListValue) {
    return value.items.map((item) => jsonValue(item));
  }
  if (value instanceof DuckDBDecimalValue) {
    return value.toDouble();
  }
  if (value instanceof DuckDBTimestampValue) {
    return instantOf(value.micros * 1000n);
  }
  if (value instanceof DuckDBTimestampNanosecondsValue) {
    return instantOf(value.nanos);
  }
  return value instanceof DuckDBDateValue || typeof value !== "string"
    ? String(value)
    : value;
};

const onConnection = <Value>(
  connection: DuckDBConnection,
  start: () => Promise<Value>,
  discard?: (value: Value) => void,
) =>
  Effect.callback<Value, QueryRefused | QueryUnavailable>((resume) => {
    const work = start();
    work.then(
      (value) => {
        resume(Effect.succeed(value));
      },
      (error: unknown) => {
        resume(Effect.fail(failureOf(error)));
      },
    );
    return Effect.sync(() => {
      connection.interrupt();
    }).pipe(
      Effect.repeat(Schedule.spaced("10 millis")),
      Effect.raceFirst(
        Effect.promise(() => Promise.allSettled([work.then(discard)])),
      ),
    );
  });

const readOnly = (connection: DuckDBConnection, sql: string) =>
  Effect.gen(function* () {
    const statements = yield* onConnection(connection, () =>
      connection.extractStatements(sql),
    );
    const statement = yield* onConnection(connection, () =>
      statements.prepare(0),
    );
    if (
      statements.count !== 1 ||
      statement.statementType !== StatementType.SELECT
    ) {
      return yield* new QueryUnavailable({
        cause: new Error("Only one SELECT statement can run"),
      });
    }
    return statement;
  });

const connected = (instance: DuckDBInstance) =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: () => instance.connect(), catch: failureOf }),
    (connection) =>
      Effect.sync(() => {
        connection.closeSync();
      }),
  );

export interface DuckDbTables {
  readonly tables: Engine["tables"];
  readonly setup: readonly string[];
}

export const duckDbEventQuery = ({ tables, setup }: DuckDbTables) =>
  Layer.effect(
    EventQuery,
    Effect.gen(function* () {
      const instance = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => DuckDBInstance.create(":memory:"),
          catch: failureOf,
        }),
        (opened) =>
          Effect.sync(() => {
            opened.closeSync();
          }),
      );
      yield* Effect.scoped(
        Effect.flatMap(connected(instance), (connection) =>
          Effect.forEach(
            setup,
            (statement) =>
              onConnection(connection, () => connection.run(statement)),
            { discard: true },
          ),
        ),
      );
      return EventQuery.of({
        engine: duckDb(tables),
        run: Effect.fn("hawkql.duckdb")(function* (
          sql: string,
          maxBytes = DEFAULT_RESULT_BYTES,
        ) {
          const connection = yield* connected(instance);
          const statement = yield* readOnly(connection, sql);
          const result = yield* Effect.acquireRelease(
            onConnection(
              connection,
              () => statement.stream(),
              (opened) => {
                opened.closeSync();
              },
            ),
            (opened) =>
              Effect.sync(() => {
                opened.closeSync();
              }),
            { interruptible: true },
          );
          const columns = result.columnNames();
          const rows: QueryRows["rows"][number][] = [];
          const encoder = new TextEncoder();
          let bytes = 0;
          for (;;) {
            const chunk = yield* onConnection(connection, () =>
              result.fetchChunk(),
            );
            if (chunk === null || chunk.rowCount === 0) {
              break;
            }
            for (const values of chunk.getRowObjects(columns)) {
              const row = Object.fromEntries(
                Object.entries(values).map(([name, value]) => [
                  name,
                  jsonValue(value),
                ]),
              );
              bytes += encoder.encode(JSON.stringify(row)).byteLength;
              if (bytes > maxBytes) {
                return yield* new QueryResultTooLarge({ limit: maxBytes });
              }
              rows.push(row);
            }
          }
          return {
            columns,
            types: result.columnTypes().map((type) => typeName(type)),
            rows,
          };
        }, Effect.scoped),
      });
    }),
  );
