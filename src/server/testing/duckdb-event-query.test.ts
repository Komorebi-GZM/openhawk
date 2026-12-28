import type { DuckDBResult } from "@duckdb/node-api";
import { DuckDBPreparedStatement } from "@duckdb/node-api";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { earlyReadContract } from "../storage/early-read.contract.ts";
import { eventQueryContract } from "../storage/event-query.contract.ts";
import { QueryRefused, QueryUnavailable } from "../storage/event-query.ts";
import { sentTextContract } from "../storage/sent-text.contract.ts";
import { openInMemory } from "./duckdb-memory.ts";

describe("DuckDB", () => {
  eventQueryContract(openInMemory);
  earlyReadContract(openInMemory);
  sentTextContract(openInMemory);

  it.effect("names types as Basin does and keeps booleans", () =>
    Effect.gen(function* () {
      const { query } = yield* openInMemory([]);
      const answer = yield* query.run(
        "SELECT 1::BIGINT AS one, sum(2) AS total, 1.5 AS ratio, true AS yes, 'x' AS word, TIMESTAMP '2026-12-07 12:00:00' AS at, DATE '2026-12-07' AS day",
      );
      expect(answer.types).toEqual([
        "int64",
        "int64",
        "float64",
        "bool",
        "string",
        "timestamp",
        "date",
      ]);
      expect(answer.rows).toEqual([
        {
          one: 1,
          total: 2,
          ratio: 1.5,
          yes: true,
          word: "x",
          at: "2026-12-07T12:00:00.000000000Z",
          day: "2026-12-07",
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps every digit of a whole number", () =>
    Effect.gen(function* () {
      const { query } = yield* openInMemory([]);
      const { rows } = yield* query.run(
        "SELECT 9007199254740991 AS safe, 9007199254740992 AS edge, 9007199254740993 AS large, -9007199254740993 AS low",
      );
      expect(rows).toEqual([
        {
          safe: 9_007_199_254_740_991,
          edge: "9007199254740992",
          large: "9007199254740993",
          low: "-9007199254740993",
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "DROP TABLE events_v1",
    "INSERT INTO identity_state (batch) VALUES (1)",
    "SELECT 1; DROP TABLE events_v1",
    "COPY events_v1 TO '/dev/null'",
    "SELECT nope",
  ])("doesn't run %s", (sql) =>
    Effect.gen(function* () {
      const { query } = yield* openInMemory([]);
      expect(yield* Effect.flip(query.run(sql))).toBeInstanceOf(
        QueryUnavailable,
      );
      const { rows } = yield* query.run(
        "SELECT (SELECT count(*) FROM events_v1) + (SELECT count(*) FROM identity_state) AS stored",
      );
      expect(rows).toEqual([{ stored: 0 }]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "(",
    ")",
    "[a",
    "[z-a]",
    "*",
    "a**",
    "a{1001}",
    "(?=a)",
    String.raw`\q`,
    "a\\",
  ])("says that %s isn't a valid pattern", (pattern) =>
    Effect.gen(function* () {
      const { query } = yield* openInMemory([]);
      const failure = yield* Effect.flip(
        query.run(`SELECT regexp_matches('a', '${pattern}')`),
      );
      expect(failure).toBeInstanceOf(QueryRefused);
      expect(failure).toHaveProperty(
        "message",
        expect.stringMatching(/^Invalid regular expression: ./u),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "stops an interrupted query and answers the next one",
    () =>
      Effect.gen(function* () {
        const { query } = yield* openInMemory([]);
        const running = yield* Effect.forkChild(
          query.run(
            "SELECT count(*) AS n FROM range(100000000000) a, range(100) b",
          ),
        );
        yield* TestClock.withLive(Effect.sleep("200 millis"));
        yield* TestClock.withLive(Fiber.interrupt(running));
        expect((yield* query.run("SELECT 1 AS one")).rows).toEqual([
          { one: 1 },
        ]);
      }).pipe(Effect.scoped),
    10_000,
  );

  it.effect("closes a result that arrives after its query is interrupted", () =>
    Effect.gen(function* () {
      const { query } = yield* openInMemory([]);
      const opened = yield* Deferred.make<DuckDBResult>();
      const release = yield* Latch.make();
      const stream = vi.spyOn(DuckDBPreparedStatement.prototype, "stream");
      stream.mockImplementationOnce(async function late(
        this: DuckDBPreparedStatement,
      ) {
        const result = await this.stream();
        await Effect.runPromise(Deferred.succeed(opened, result));
        await Effect.runPromise(release.await);
        return result;
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stream.mockRestore();
        }),
      );
      const running = yield* Effect.forkChild(query.run("SELECT 1 AS one"));
      const close = vi.spyOn(yield* Deferred.await(opened), "closeSync");
      const stopped = yield* Effect.forkChild(Fiber.interrupt(running));
      yield* TestClock.withLive(Effect.sleep("50 millis"));
      expect(close).not.toHaveBeenCalled();
      yield* release.open;
      yield* TestClock.withLive(Fiber.join(stopped));
      expect(close).toHaveBeenCalledOnce();
    }).pipe(Effect.scoped),
  );
});
