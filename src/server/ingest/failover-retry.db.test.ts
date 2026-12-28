import { PgClient } from "@effect/sql-pg";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import { isTransientConnection } from "../../db/outage.ts";
import { testDatabaseLayer } from "../testing/test-database.ts";

const connection = testDatabaseLayer(1).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);

const failureOf = (text: string) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(connection), (context) =>
      PgClient.PgClient.use((sql) => sql.unsafe(text)).pipe(
        Effect.provideContext(context),
      ),
    ),
  ).pipe(Effect.flip);

it.effect(
  "treats a backend terminated by the server as a lost connection",
  () =>
    Effect.gen(function* () {
      const error = yield* failureOf(
        "select pg_terminate_backend(pg_backend_pid())",
      );
      expect(isTransientConnection(error)).toBe(true);
    }),
);

it.effect("treats a query error as final", () =>
  Effect.gen(function* () {
    expect(isTransientConnection(yield* failureOf("select 1 / 0"))).toBe(false);
    expect(
      isTransientConnection(yield* failureOf("select * from no_such_table")),
    ).toBe(false);
  }),
);
