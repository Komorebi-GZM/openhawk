import { D1Client } from "@effect/sql-d1";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { makeWithDefaults } from "drizzle-orm/effect-d1";
import type { EffectSQLiteD1Database } from "drizzle-orm/effect-d1";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { Cause, Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import {
  ConnectionError,
  ConstraintError,
  isSqlError,
  SerializationError,
  SqlError,
  StatementTimeoutError,
  UniqueViolation,
  UnknownError,
} from "effect/sql/SqlError";

import { ScanUnfinished } from "./failure.ts";
import type { QueryFailure } from "./failure.ts";

// https://developers.cloudflare.com/d1/observability/debug-d1/
const RETRYABLE = [
  "D1 DB reset because its code was updated",
  "Internal error while starting up D1 DB storage",
  "Internal error in D1 DB storage",
  "Network connection lost",
  "Replica disconnected from primary",
  "Cannot resolve D1 DB due to transient issue",
];
const OVERLOADED = "D1 DB is overloaded";
const UNREACHABLE = [
  ...RETRYABLE,
  OVERLOADED,
  "D1 DB storage operation exceeded timeout",
];
const UNIQUE = /UNIQUE constraint failed: (?<constraint>[^:]+)/u;

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.message}\n${messageOf(error.cause)}` : "";

const reasonOf = (cause: unknown) => {
  const message = messageOf(cause);
  const constraint = UNIQUE.exec(message)?.groups?.["constraint"];
  if (constraint !== undefined) {
    return new UniqueViolation({ cause, message, constraint });
  }
  if (message.includes("FOREIGN KEY constraint failed")) {
    return new ConstraintError({ cause, message });
  }
  return UNREACHABLE.some((text) => message.includes(text))
    ? new ConnectionError({ cause, message })
    : new UnknownError({ cause, message });
};

const d1Failure = (error: unknown): SqlError => {
  if (Cause.isCause(error)) {
    return d1Failure(Cause.squash(error));
  }
  if (isSqlError(error)) {
    return new SqlError({ reason: reasonOf(error.reason.cause) });
  }
  return error instanceof Error && error.cause !== undefined
    ? d1Failure(error.cause)
    : new SqlError({ reason: reasonOf(error) });
};

const reports =
  (texts: readonly string[]) =>
  ({ reason }: SqlError) =>
    reason instanceof ConnectionError &&
    texts.some((text) => reason.message.includes(text));

export const isRetryableD1 = reports(RETRYABLE);

const isOverloaded = reports([OVERLOADED]);

export const refusalD1 = (error: SqlError) =>
  isOverloaded(error) && !isRetryableD1(error) ? "overloaded" : null;

export const valuesOf = (values: readonly (number | string)[]) =>
  sql`(select value from json_each(${JSON.stringify(values)}))`;

export const unindexed = (column: SQLWrapper) => sql`+${column}`;

const SCAN_MS = 4000;

const QUICK_PIECE_MS = 250;
const SLOW_PIECE_MS = 500;
const MOST_GROWTH = 8;

export const scanPace = (first: number) =>
  Effect.map(Clock.currentTimeMillis, (started) => {
    let size = first;
    let asked: number | undefined;
    return Effect.flatMap(Clock.currentTimeMillis, (now) => {
      if (now - started >= SCAN_MS) {
        return Effect.fail(new ScanUnfinished());
      }
      const took = asked === undefined ? QUICK_PIECE_MS : now - asked;
      asked = now;
      if (took < QUICK_PIECE_MS) {
        size = Math.min(size * 2, first * MOST_GROWTH);
      } else if (took > SLOW_PIECE_MS) {
        size = Math.max(Math.ceil(size / 2), first);
      }
      return Effect.succeed(size);
    });
  });

const SLOWEST_STEP_NS = 14;
const STEPS_PER_MS = 1_000_000 / SLOWEST_STEP_NS;
const QUICK_STEPS = QUICK_PIECE_MS * STEPS_PER_MS;

export const scanSteps = ({ batch }: D1["Service"]) =>
  Effect.map(scanPace(QUICK_STEPS), (pace) => {
    let left = QUICK_STEPS;
    return (steps: number) => {
      if (steps > SCAN_MS * STEPS_PER_MS) {
        return Effect.fail(new ScanUnfinished());
      }
      left -= steps;
      return left >= 0
        ? Effect.void
        : Effect.map(Effect.andThen(batch([sql`select 1`]), pace), (size) => {
            left = size - steps;
          });
    };
  });
export type ScanSteps = Effect.Success<ReturnType<typeof scanSteps>>;

export type ScanPace = Effect.Success<ReturnType<typeof scanPace>>;

const ATTEMPTS = 20;

export const untilSettled = <Value, Failure, Requires>(
  attempt: Effect.Effect<Option.Option<Value>, Failure, Requires>,
): Effect.Effect<Value, Failure | SqlError, Requires> =>
  Effect.gen(function* () {
    for (let tried = 0; tried < ATTEMPTS; tried += 1) {
      const settled = yield* attempt;
      if (Option.isSome(settled)) {
        return settled.value;
      }
    }
    const message = `other writers won ${ATTEMPTS} times in a row`;
    return yield* new SqlError({
      reason: new SerializationError({ cause: new Error(message), message }),
    });
  });

const STALE_READ = "stale_read";

const isStaleRead = (error: SqlError) =>
  error.reason.message.includes(STALE_READ);

export const fromNow = (ms: number) =>
  sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${`${(ms / 1000).toFixed(3)} seconds`})`;

export const daysBefore = (days: SQLWrapper) =>
  sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || ${days} || ' days')`;

export const micros = (time: SQLWrapper) => sql`replace(${time}, 'Z', '000Z')`;

export const ageMs = (time: SQLWrapper) =>
  sql`cast(round((unixepoch('now', 'subsec') - unixepoch(${time}, 'subsec')) * 1000) as integer)`;

export const within =
  (ms: number) =>
  <Value, Failure, Requires>(
    effect: Effect.Effect<Value, Failure, Requires>,
  ): Effect.Effect<Value, Failure | SqlError, Requires> =>
    Effect.timeoutOrElse(effect, {
      duration: ms,
      orElse: () => {
        const message = `the query took longer than ${ms} ms`;
        return Effect.fail(
          new SqlError({
            reason: new StatementTimeoutError({
              cause: new Error(message),
              message,
            }),
          }),
        );
      },
    });

const dialect = new SQLiteDialect();

type Rows<Row extends Schema.Constraint> = Effect.Effect<
  readonly Row["Type"][],
  QueryFailure,
  Row["DecodingServices"]
>;

export class D1 extends Context.Service<
  D1,
  {
    readonly db: EffectSQLiteD1Database;
    readonly rows: <Row extends Schema.Constraint>(
      row: Row,
      query: Effect.Effect<readonly unknown[], unknown>,
    ) => Rows<Row>;
    readonly batch: (
      statements: readonly SQLWrapper[],
    ) => Effect.Effect<readonly (readonly unknown[])[], SqlError>;
  }
>()("openhawk/D1") {}

export const batchWhile = (
  { batch }: D1["Service"],
  condition: SQL,
  statements: readonly SQLWrapper[],
): Effect.Effect<Option.Option<readonly (readonly unknown[])[]>, SqlError> =>
  batch([
    sql`select json_extract('{}',
      case when ${condition} then '$' else ${STALE_READ} end)`,
    ...statements,
  ]).pipe(
    Effect.map(([, ...answers]) => Option.some(answers)),
    Effect.catchIf(isStaleRead, () => Effect.succeedNone),
  );

export const readRows = <Row extends Schema.Constraint>(
  batch: D1["Service"]["batch"],
  row: Row,
  statement: SQLWrapper,
): Rows<Row> =>
  Effect.flatMap(batch([statement]), ([found]) =>
    Schema.decodeUnknownEffect(Schema.Array(row))(found),
  );

export type D1Binding = D1Client.D1ClientConfig["db"];

export const d1ClientLayer = (database: D1Binding): Layer.Layer<D1> =>
  Layer.effect(
    D1,
    Effect.gen(function* () {
      const client = yield* D1Client.make({ db: database });
      const db = yield* makeWithDefaults({}).pipe(
        Effect.provideService(D1Client.D1Client, client),
      );
      return D1.of({
        db,
        rows: (row, query) =>
          query.pipe(
            Effect.mapError(d1Failure),
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(row))),
          ),
        batch: (statements) =>
          client
            .batch(
              statements.map((statement) => {
                const { params, sql: text } = dialect.sqlToQuery(
                  statement.getSQL(),
                );
                return client.unsafe(text, params);
              }),
            )
            .pipe(Effect.mapError(d1Failure)),
      });
    }),
  ).pipe(Layer.provide(Reactivity.layer));
