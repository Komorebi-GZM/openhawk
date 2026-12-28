import { Clock, Context, Effect, Layer, Semaphore } from "effect";

import type { D1Binding } from "../../db/d1.ts";
import { d1Database } from "../../db/database.ts";
import { FoldD1 } from "../../fold/layer-d1.ts";
import { migratedD1, portableSql, TestDatabase } from "./databases.ts";
import { seedPersons } from "./persons.ts";

const READ = /^\s*(?:select|with)\b/iu;

type Statement = ReturnType<D1Binding["prepare"]>;

const measuredBinding = (db: D1Binding, read: number[]): D1Binding => {
  const own = new WeakMap<Statement, Statement>();
  const measured = (statement: Statement, isRead: boolean): Statement => {
    const all = async <Row>() => {
      const answer = await statement.all<Row>();
      read.push(answer.meta.rows_read);
      return answer;
    };
    const proxy = new Proxy(statement, {
      get: (target, key): unknown => {
        switch (key) {
          case "bind": {
            return (...values: unknown[]) =>
              measured(target.bind(...values), isRead);
          }
          case "all": {
            return all;
          }
          case "raw": {
            return async () => {
              if (isRead) {
                await all();
              }
              return target.raw();
            };
          }
          default: {
            return Reflect.get(target, key);
          }
        }
      },
    });
    own.set(proxy, statement);
    return proxy;
  };
  return new Proxy(db, {
    get: (target, key): unknown => {
      switch (key) {
        case "prepare": {
          return (text: string) =>
            measured(target.prepare(text), READ.test(text));
        }
        case "batch": {
          return async (statements: readonly Statement[]) => {
            const answers = await target.batch(
              statements.map((statement) => own.get(statement) ?? statement),
            );
            read.push(...answers.map(({ meta }) => meta.rows_read));
            return answers;
          };
        }
        default: {
          return Reflect.get(target, key);
        }
      }
    },
  });
};

class RowsRead extends Context.Service<RowsRead, number[]>()(
  "openhawk/testing/RowsRead",
) {}

export const MeasuredD1 = Layer.unwrap(
  Effect.map(migratedD1, (db) => {
    const read: number[] = [];
    const modules = d1Database(
      measuredBinding(db, read),
      FoldD1(Semaphore.makeUnsafe(1)),
    );
    return Layer.mergeAll(
      modules,
      Layer.succeed(RowsRead, read),
      Layer.succeed(TestDatabase, {
        dialect: "d1",
        layer: modules,
        run: (statement) =>
          Effect.map(
            Effect.promise(() => db.prepare(statement).all()),
            ({ results }) => results,
          ),
        empty: Effect.void,
      }),
    );
  }),
).pipe(Layer.orDie);

export const rowsReadBy = <Value, Failure, Requires>(
  effect: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.gen(function* () {
    const read = yield* RowsRead;
    read.length = 0;
    const value = yield* effect;
    return { value, read: [...read] };
  });

export const seedCrowd = (people: number) =>
  Effect.andThen(
    seedPersons(1, people),
    portableSql(`insert into person_distinct_ids
      (project_id, distinct_id, person_id, seq)
      select project_id, root_distinct_id, id, pk from persons`),
  );

export const totalOf = (read: readonly number[]) =>
  read.reduce((total, rows) => total + rows, 0);

export const slowed = <Value, Failure, Requires>(
  effect: Effect.Effect<Value, Failure, Requires>,
  ms: number,
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    let now = yield* clock.currentTimeMillis;
    return yield* Effect.provideService(effect, Clock.Clock, {
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) => clock.sleep(duration),
      currentTimeMillis: Effect.sync(() => {
        now += ms;
        return now;
      }),
    });
  });
