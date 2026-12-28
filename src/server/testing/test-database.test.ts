import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit } from "effect";

import { isTestDatabase, testDatabaseUrl } from "./test-database.ts";

describe("the database tests' guard", () => {
  it.each([
    ["postgres://u:p@db.example:5432/openhawk_test_alice", true],
    ["postgres://u:p@localhost/openhawk-test", true],
    ["postgres://u:p@test.db.internal/openhawk", true],
    ["postgres://u:p@db.example:5432/postgres", false],
    ["postgres://u:p@db.example:5432/openhawk", false],
    ["postgres://u:p@db.example:5432/contest", false],
    ["postgres://u:p@latest.example/openhawk", false],
  ])("treats %s as a test database: %s", (url, expected) => {
    expect(isTestDatabase(new URL(url))).toBe(expected);
  });

  it.effect("refuses to hand out an unmarked database's URL", () =>
    Effect.gen(function* test() {
      const exit = yield* Effect.exit(
        testDatabaseUrl.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              TEST_DATABASE_URL: "postgres://u:secret@db.example/postgres",
            }),
          ),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).not.toContain("secret");
    }),
  );
});
