import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";

import { databaseLayer } from "./database.ts";

const HYPERDRIVE = { connectionString: "postgres://openhawk@127.0.0.1/none" };

const failure = (env: Parameters<typeof databaseLayer>[0]) => {
  const database = databaseLayer(env);
  return Result.isFailure(database) ? database.failure.message : "configured";
};

describe("the database setting", () => {
  it("refuses a provider it does not know, even when a database is bound", () => {
    expect(failure({ HYPERDRIVE })).toBe(
      'DATABASE_PROVIDER must be "d1" or "postgres", not undefined.',
    );
    expect(failure({ DATABASE_PROVIDER: "Postgres", HYPERDRIVE })).toBe(
      'DATABASE_PROVIDER must be "d1" or "postgres", not "Postgres".',
    );
  });

  it("asks for the binding of the provider it was given, never the other's", () => {
    expect(failure({ DATABASE_PROVIDER: "postgres", HYPERDRIVE })).toBe(
      "configured",
    );
    expect(failure({ DATABASE_PROVIDER: "d1", HYPERDRIVE })).toBe(
      'DATABASE_PROVIDER is "d1", but the Worker has no DB binding.',
    );
    expect(failure({ DATABASE_PROVIDER: "postgres" })).toBe(
      'DATABASE_PROVIDER is "postgres", but the Worker has no HYPERDRIVE binding.',
    );
  });
});
