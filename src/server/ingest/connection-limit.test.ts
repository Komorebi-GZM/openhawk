import { expect, layer } from "@effect/vitest";
import { Duration, Effect } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { call, testApp } from "../testing/app.ts";
import { logged } from "../testing/logs.ts";
import {
  digestOf,
  isolate,
  projectRow,
  rows,
  sentEvents,
} from "../testing/token-isolate.ts";
import { body, event, headers } from "./capture-v1.test-support.ts";
import { TOKEN_CACHE_LIMITS } from "./token-authority.ts";

const POOL = "Failed to acquire a connection from the pool.";

const failing = (code: string, text: string) => () =>
  Effect.fail(
    new SqlError({
      reason: new UnknownError({
        cause: Object.assign(new Error(text), { code }),
        message: "PgConnection: Query failed",
        operation: "query",
      }),
    }),
  );

layer(testApp)("a project lookup that Postgres refuses", (cache) => {
  cache.effect.each([
    ["53000", "insufficient resources"],
    ["53100", "could not extend file: No space left on device"],
    ["53200", "out of shared memory"],
    ["53300", "sorry, too many clients already"],
    ["53300", "remaining connection slots are reserved"],
    ["53400", "configuration limit exceeded"],
    ["58000", POOL],
  ] as const)(
    "%s, %s: a remembered token works after one lookup, one never seen gets 503 until Postgres answers",
    ([code, text]) =>
      Effect.gen(function* () {
        const token = "phc_full";
        const digest = yield* digestOf(token);
        const worker = isolate(
          TOKEN_CACHE_LIMITS,
          rows([projectRow(digest, 21, { session_recording_opt_in: true })]),
        );
        expect((yield* worker.capture(token, "before")).status).toBe(200);
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = failing(code, text);
        expect((yield* worker.capture(token, "during")).status).toBe(200);
        expect(worker.postgres.queries).toBe(2);
        const v1 = yield* call(
          "/i/v1/analytics/events",
          {
            method: "POST",
            headers: headers({ authorization: `Bearer ${token}` }),
            body: body([event({ event: "during v1" })]),
          },
          worker.resources,
        );
        expect(v1.status).toBe(200);
        for (const answer of [
          yield* worker.flags(token),
          yield* worker.config(token),
        ]) {
          expect(answer.status).toBe(200);
          expect(answer.body).toMatchObject({ sessionRecording: false });
        }
        expect(worker.postgres.queries).toBe(5);
        const unseen = "phc_full_unseen";
        expect((yield* worker.capture(unseen, "during")).status).toBe(503);
        expect((yield* worker.flags(unseen)).status).toBe(503);
        worker.postgres.answer = rows([
          projectRow(yield* digestOf(unseen), 22),
        ]);
        expect((yield* worker.capture(unseen, "after")).status).toBe(200);
        expect(sentEvents(worker.sent)).toEqual([
          ["before", 21],
          ["during", 21],
          ["during v1", 21],
          ["after", 22],
        ]);
      }),
  );

  cache.effect.each([
    ["28P01", "password authentication failed"],
    ["3D000", "database does not exist"],
    ["42501", "permission denied for table projects"],
    ["42601", "syntax error"],
    ["42P01", 'relation "projects" does not exist'],
    ["42P01", POOL],
    ["55P03", "canceling statement due to lock timeout"],
    ["57014", "canceling statement due to statement timeout"],
    ["58000", "Hyperdrive does not support this"],
    ["58030", "could not read file"],
  ] as const)("%s, %s: also refuses a remembered token", ([code, text]) =>
    Effect.gen(function* () {
      const token = "phc_broken";
      const digest = yield* digestOf(token);
      const worker = isolate(
        TOKEN_CACHE_LIMITS,
        rows([projectRow(digest, 23)]),
      );
      expect((yield* worker.capture(token, "before")).status).toBe(200);
      yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
      worker.postgres.answer = failing(code, text);
      expect((yield* worker.capture(token, "during")).status).toBe(503);
      expect((yield* worker.flags(token)).status).toBe(503);
      expect(sentEvents(worker.sent)).toEqual([["before", 23]]);
    }),
  );

  cache.effect("a token given to another project follows the last answer", () =>
    Effect.gen(function* () {
      const token = "phc_moved";
      const digest = yield* digestOf(token);
      const worker = isolate(TOKEN_CACHE_LIMITS, rows([projectRow(digest, 1)]));
      expect((yield* worker.capture(token, "before")).status).toBe(200);
      const refusing = failing("53300", "sorry, too many clients already");
      for (const [answer, name] of [
        [refusing, "not told yet"],
        [rows([projectRow(digest, 2)]), "told"],
        [refusing, "refused again"],
      ] as const) {
        yield* TestClock.adjust(Duration.millis(TOKEN_CACHE_LIMITS.foundMs));
        worker.postgres.answer = answer;
        expect((yield* worker.capture(token, name)).status).toBe(200);
      }
      expect(sentEvents(worker.sent)).toEqual([
        ["before", 1],
        ["not told yet", 1],
        ["told", 2],
        ["refused again", 2],
      ]);
    }),
  );

  cache.effect("a shortage is logged again after a minute, not before", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const token = "phc_noticed";
        const digest = yield* digestOf(token);
        const worker = isolate(
          { ...TOKEN_CACHE_LIMITS, foundMs: 0 },
          rows([projectRow(digest, 24)]),
        );
        const warnings = () =>
          lines.filter((line) => line.includes("remembered projects")).length;
        expect((yield* worker.capture(token, "before")).status).toBe(200);
        expect(warnings()).toBe(0);
        worker.postgres.answer = failing("58000", POOL);
        expect((yield* worker.capture(token, "first")).status).toBe(200);
        expect(warnings()).toBe(1);
        yield* TestClock.adjust(Duration.millis(59_999));
        expect((yield* worker.capture(token, "second")).status).toBe(200);
        expect(warnings()).toBe(1);
        yield* TestClock.adjust(Duration.millis(1));
        expect((yield* worker.capture(token, "third")).status).toBe(200);
        expect(warnings()).toBe(2);
        expect(lines.join("")).not.toContain(token);
        expect(lines.join("")).not.toContain("visitor");
      }),
    ),
  );
});
