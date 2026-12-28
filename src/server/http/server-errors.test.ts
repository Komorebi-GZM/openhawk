import { expect, layer, vi } from "@effect/vitest";
import { everyApp } from "@every-app/sdk/server";
import { callTool } from "@every-app/sdk/testing";
import { Context, Effect, Option, Result } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";

import { basinEventQuery } from "../../stacks/cloudflare/event-query.ts";
import { TOKEN_CACHE_LIMITS, TokenCache } from "../ingest/token-authority.ts";
import { EventQuery } from "../storage/event-query.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { testApp } from "../testing/app.ts";
import { capturedLogs } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import type { Answer } from "../testing/token-isolate.ts";
import { digestOf, isolate, projectRow } from "../testing/token-isolate.ts";
import { makeTools } from "../tools/index.ts";
import { Database } from "./request-services.ts";

const TOKEN = "phc_logged";
const PERSON = "Alice Example of 12 Hill Road";

const quoting = Object.assign(
  new Error(`invalid input syntax for type bigint: "${PERSON}"`),
  { code: "22P02" },
);
const refusesValue: Answer = () =>
  Effect.fail(
    new SqlError({
      reason: new UnknownError({
        cause: quoting,
        message: quoting.message,
        operation: "execute",
      }),
    }),
  );

const logOf = (answer: Answer) =>
  Effect.gen(function* () {
    const logs = capturedLogs();
    const worker = isolate(TOKEN_CACHE_LIMITS, answer);
    expect((yield* logs.capture(worker.flags(TOKEN))).status).toBe(503);
    return logs.lines;
  });

layer(testApp)("the error line of a 5xx answer", (it) => {
  it.effect(
    "gives Postgres's error code, never its message, which can quote a value",
    () =>
      Effect.gen(function* () {
        const lines = yield* logOf(refusesValue);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('"error":"22P02"');
        expect(lines[0]).not.toContain(PERSON);
      }),
  );

  it.effect("names a row that fails its schema without quoting the row", () =>
    Effect.gen(function* () {
      const digest = yield* digestOf(TOKEN);
      const lines = yield* logOf(() =>
        Effect.succeed([{ ...projectRow(digest, 1), settings: PERSON }]),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("SchemaError");
      expect(lines[0]).not.toContain(PERSON);
    }),
  );

  it.effect("holds for an agent tool too, and the agent sees no message", () =>
    Effect.gen(function* () {
      const { fake, authority } = isolate(TOKEN_CACHE_LIMITS, refusesValue);
      const worker = everyApp(() => new Response(null, { status: 404 }), {
        tools: makeTools(() =>
          Context.make(Database, Result.succeed(fake)).pipe(
            Context.add(ReplayStore, bucketReplayStore(memoryBucket())),
            Context.add(TokenCache, authority),
            Context.add(EventQuery, basinEventQuery(Option.none())),
          ),
        ),
      });
      const written = vi.spyOn(console, "error").mockReturnValue();
      const answer = yield* Effect.promise(() =>
        callTool(
          worker,
          "project_get",
          { id: 1 },
          { user: { orgRole: "owner" } },
        ),
      );
      const lines = written.mock.calls.flat().map(String);
      written.mockRestore();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/"route":"tool","status":500.*"error":"22P02"/u);
      expect(lines[0]).not.toContain(PERSON);
      expect(answer).toMatchObject({ result: { isError: true } });
      expect(JSON.stringify(answer)).not.toContain(PERSON);
    }),
  );
});
