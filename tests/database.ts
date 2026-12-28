import { PgClient } from "@effect/sql-pg";
import { Context, Effect, Layer, Schema, Semaphore } from "effect";

import { d1OverHttp } from "../dev/d1-over-http.ts";
import { DevDatabase } from "../dev/dev-database.ts";
import { d1Database, postgresDatabase } from "../src/db/database.ts";
import { FoldD1 } from "../src/fold/layer-d1.ts";
import { testDatabaseLayer } from "../src/server/testing/test-database.ts";
import { OPENHAWK_URL } from "./endpoints.ts";

export class E2EDatabase extends Context.Service<
  E2EDatabase,
  {
    readonly dialect: Effect.Success<typeof DevDatabase>;
    readonly run: (
      statement: string,
    ) => Effect.Effect<readonly unknown[], unknown>;
  }
>()("openhawk/tests/E2EDatabase") {}

const Answer = Schema.Struct({ results: Schema.Array(Schema.Unknown) });

const Postgres = Layer.merge(
  postgresDatabase(testDatabaseLayer(2)),
  Layer.effect(
    E2EDatabase,
    Effect.map(PgClient.PgClient, (sql) =>
      E2EDatabase.of({
        dialect: "postgres",
        run: (statement) => sql.unsafe(statement),
      }),
    ),
  ).pipe(Layer.provide(testDatabaseLayer(2))),
);

const D1 = Layer.suspend(() => {
  const binding = d1OverHttp(OPENHAWK_URL);
  return Layer.merge(
    d1Database(binding, FoldD1(Semaphore.makeUnsafe(1))),
    Layer.succeed(E2EDatabase, {
      dialect: "d1",
      run: (statement) =>
        Effect.tryPromise(() => binding.prepare(statement).all()).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Answer)),
          Effect.map((answer) => answer.results),
        ),
    }),
  );
});

export const Database = Layer.unwrap(
  Effect.map(DevDatabase, (dialect) => (dialect === "d1" ? D1 : Postgres)),
);

export const portableSql = (statement: string) =>
  Effect.flatMap(E2EDatabase, (database) => database.run(statement));

export const dialectSql = (
  statements: Readonly<Record<E2EDatabase["Service"]["dialect"], string>>,
) =>
  Effect.flatMap(E2EDatabase, (database) =>
    database.run(statements[database.dialect]),
  );

export const markFirstEvent = (projectId: number) =>
  portableSql(`insert into project_arrivals (project_id,events_first_at)
    values (${projectId},'${new Date(Date.now() - 3 * 86_400_000).toISOString()}')
    on conflict(project_id) do update set events_first_at=excluded.events_first_at`);
