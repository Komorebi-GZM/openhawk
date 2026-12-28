import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { migrationTargets, sameDatabase } from "./migration-targets.ts";

const DEV = "postgres://me@localhost:5432/openhawk";
const TEST = "postgres://me@localhost:5432/openhawk_test";

const targets = (env: Readonly<Record<string, string>>) =>
  Effect.provideService(
    migrationTargets,
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown(env),
  );

const refusal = (env: Readonly<Record<string, string>>) =>
  Effect.map(Effect.flip(targets(env)), (error) => error.message);

describe("migrationTargets", () => {
  it.effect("migrates the dev and test databases", () =>
    Effect.gen(function* test() {
      expect(
        yield* targets({
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: DEV,
          TEST_DATABASE_URL: TEST,
        }),
      ).toEqual([DEV, TEST]);
    }),
  );

  it.effect("refuses when both settings name the same database", () =>
    Effect.gen(function* test() {
      for (const dev of [
        TEST,
        "postgresql://other@127.0.0.1/openhawk_test",
        "postgres://me@localhost:5432/openhawk_test?sslmode=disable",
      ]) {
        expect(
          yield* refusal({
            CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: dev,
            TEST_DATABASE_URL: TEST,
          }),
        ).toBe(
          "TEST_DATABASE_URL names the dev database. Give the tests a database of their own.",
        );
      }
    }),
  );

  it("tells databases apart by host, port and name", () => {
    expect(
      sameDatabase(TEST, "postgres://me@localhost:5433/openhawk_test"),
    ).toBe(false);
    expect(sameDatabase(TEST, "postgres://me@db.internal/openhawk_test")).toBe(
      false,
    );
    expect(sameDatabase(TEST, DEV)).toBe(false);
  });

  it.effect("migrates only the test database when development runs on D1", () =>
    Effect.gen(function* test() {
      expect(yield* targets({ TEST_DATABASE_URL: TEST })).toEqual([TEST]);
    }),
  );

  it.effect("refuses before migrating anything without a test database", () =>
    Effect.gen(function* test() {
      expect(
        yield* refusal({
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: DEV,
        }),
      ).toBe("Put TEST_DATABASE_URL in .env.local first.");
    }),
  );

  it.effect("refuses a URL that isn't a Postgres database", () =>
    Effect.gen(function* test() {
      for (const dev of [
        "OpenHawk",
        "mysql://me@localhost/openhawk",
        "postgres://me@localhost",
        "postgres://me@localhost/",
      ]) {
        expect(
          yield* refusal({
            CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: dev,
            TEST_DATABASE_URL: TEST,
          }),
        ).toBe(
          "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.local must be a postgres:// URL that names a database.",
        );
      }
    }),
  );

  it.effect("refuses a test database that isn't marked test", () =>
    Effect.gen(function* test() {
      expect(
        yield* refusal({
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: DEV,
          TEST_DATABASE_URL: "postgres://me@localhost:5432/openhawk_other",
        }),
      ).toBe("TEST_DATABASE_URL's database or host name must be marked test.");
    }),
  );
});
