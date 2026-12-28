import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";

import type { DatabaseLayer } from "../../db/database.ts";
import * as app from "../testing/app.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";

const failing = (code: string, text: string) =>
  scriptedPg(() =>
    Effect.fail(
      new SqlError({
        reason: new UnknownError({
          cause: Object.assign(new Error(text), { code }),
          message: "PgConnection: Query failed",
          operation: "query",
        }),
      }),
    ),
  );

const ask = (database: DatabaseLayer, method: "GET" | "POST", path: string) =>
  app.call(
    `/api/projects/1/${path}/`,
    {
      method,
      headers: { authorization: "Bearer phx_test" },
      ...(method === "POST" ? { body: "{}" } : {}),
    },
    { database },
  );

layer(app.testApp)("API endpoints", (it) => {
  it.effect.each([
    ["can't be reached", app.unreachableDatabase, 503],
    ["is shutting down", failing("57P01", "terminating connection"), 503],
    ["has no connections left", failing("53300", "too many clients"), 503],
    [
      "has a full pool",
      failing("58000", "Failed to acquire a connection from the pool."),
      503,
    ],
    ["has no such table", failing("42P01", "relation does not exist"), 500],
  ] as const)(
    "answer a read, but never a write, as worth repeating when Postgres %s",
    ([, database, status]) =>
      Effect.gen(function* test() {
        const read = yield* ask(database, "GET", "persons");
        expect(read.status).toBe(status);
        expect(read.headers["retry-after"]).toBe(
          status === 503 ? "1" : undefined,
        );
        const write = yield* ask(database, "POST", "dashboards");
        expect(write.status).toBe(500);
        expect(write.headers["retry-after"]).toBeUndefined();
        expect(write.body).toEqual({
          type: "server_error",
          code: "error",
          detail: "A server error occurred.",
          attr: null,
        });
      }),
  );
});
