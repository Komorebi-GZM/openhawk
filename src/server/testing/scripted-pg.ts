import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, Statement } from "effect/sql";
import type { SqlConnection, SqlError } from "effect/sql";

import { postgresDatabase } from "../../db/database.ts";
import type { DatabaseLayer } from "../../db/database.ts";

export type Answer = (
  sql: string,
  params: readonly unknown[],
) => Effect.Effect<readonly object[], SqlError.SqlError>;

const refuse = (what: string) =>
  Effect.die(new Error(`The scripted database does not run ${what}.`));

const PgJson = Statement.custom<PgClient.PgCustom>("PgJson");

const connection = (answer: Answer): SqlConnection.Connection => ({
  execute: (sql, params) => answer(sql, params),
  executeUnprepared: () => refuse("unprepared statements"),
  executeRaw: () => refuse("raw statements"),
  executeStream: () =>
    Stream.die(new Error("The scripted database does not stream.")),
  executeValues: () => refuse("value rows"),
  executeValuesUnprepared: () => refuse("value rows"),
});

const client = (answer: Answer) =>
  Effect.map(
    SqlClient.make({
      acquirer: Effect.succeed(connection(answer)),
      compiler: PgClient.makeCompiler(),
      driver: "pg",
      spanAttributes: [],
    }),
    (sql) =>
      Object.assign(sql, {
        [PgClient.TypeId]: PgClient.TypeId,
        config: {},
        json: (value: unknown) => Statement.fragment([PgJson(value)]),
        listen: () => refuse("LISTEN"),
        notify: () => refuse("NOTIFY"),
        poolStats: refuse("pool statistics"),
        queryTextValues: () => refuse("text values"),
      }),
  );

export const scriptedPg = (answer: Answer): DatabaseLayer =>
  postgresDatabase(
    Layer.effect(PgClient.PgClient, client(answer)).pipe(
      Layer.provide(Reactivity.layer),
    ),
  );
