import { expect, it } from "@effect/vitest";
import { Clock, Duration, Effect, Fiber } from "effect";
import {
  ConnectionError,
  SqlError,
  SqlSyntaxError,
  StatementTimeoutError,
  UnknownError,
} from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import {
  PRIMARY_FAILOVER,
  RECONNECT_SPACING,
} from "../ingest/failover-retry.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { serve, testApp } from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import type { Answer } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_failover";

const reported = (
  Reason: typeof UnknownError | typeof ConnectionError,
  code: string,
  text: string,
) =>
  new SqlError({
    reason: new Reason({
      cause: Object.assign(new Error(text), { code }),
      message: "PgConnection: Query failed",
      operation: "query",
    }),
  });

const noPrimary = reported(
  ConnectionError,
  "08P01",
  "no primary available for branch",
);
const shuttingDown = reported(
  UnknownError,
  "57P03",
  "the database system is shutting down",
);
const terminated = reported(
  UnknownError,
  "57P01",
  "terminating connection due to administrator command",
);
const unsupported = reported(
  UnknownError,
  "58000",
  "Hyperdrive does not currently support MySQL COM_STMT_PREPARE messages",
);
const missingTable = new SqlError({
  reason: new SqlSyntaxError({
    cause: Object.assign(new Error('relation "projects" does not exist'), {
      code: "42P01",
    }),
    message: "PgConnection: Query failed",
    operation: "query",
  }),
});
const statementTimeout = new SqlError({
  reason: new StatementTimeoutError({
    cause: Object.assign(
      new Error("canceling statement due to statement timeout"),
      { code: "57014" },
    ),
    message: "PgConnection: Query failed",
    operation: "query",
  }),
});

const database = (outcome: (attempt: number) => SqlError | undefined) =>
  Effect.gen(function* () {
    const digest = yield* tokenDigest(token).pipe(
      Effect.provide(WebCryptoLayer),
    );
    const state = { attempts: 0 };
    const pages: StreamRecord[][] = [];
    const query: Answer = () => {
      state.attempts++;
      const failure = outcome(state.attempts);
      return failure === undefined
        ? Effect.succeed([
            {
              id: "7",
              digest,
              erased: [],
              anonymizeIps: false,
              settings: {},
              recordingSet: false,
              recordingOptIn: null,
            },
          ])
        : Effect.fail(failure);
    };
    const pg = scriptedPg(query);
    const sink = pipelineEventSink(
      { database: pg, tokens: freshTokens() },
      pipelineEventStream({
        send(rows) {
          pages.push(rows);
          return Promise.resolve();
        },
      }),
      bucketReplayStore(memoryBucket()),
    );
    return { sink, state, pages };
  });

const STEP = Duration.millis(50);

const settle = TestClock.withLive(Effect.sleep(Duration.millis(5)));

const advance = (span: Duration.Duration) =>
  Effect.gen(function* () {
    const steps = Math.ceil(Duration.toMillis(span) / Duration.toMillis(STEP));
    for (let step = 0; step < steps; step++) {
      yield* settle;
      yield* TestClock.adjust(STEP);
    }
    yield* settle;
  });

const PAST_THE_BOUND = Duration.sum(
  PRIMARY_FAILOVER,
  Duration.times(RECONNECT_SPACING, 2),
);

const capture = (sink: ReturnType<typeof pipelineEventSink>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const body = JSON.stringify({
      event: "signup",
      uuid: "0193f6d2-7c1e-7000-8000-000000000042",
      properties: { token, distinct_id: "customer-1" },
    });
    return yield* Effect.forkChild(
      Effect.gen(function* () {
        const response = yield* serve(
          new Request("https://openhawk.test/e/", {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "content-length": String(new TextEncoder().encode(body).length),
            },
          }),
          { sink, clock },
        );
        return {
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: yield* Effect.promise(() => response.text()),
        };
      }).pipe(Effect.provide(testApp)),
    );
  });

it.effect(
  "accepts the event when the lookup fails twice on a lost connection and then succeeds",
  () =>
    Effect.gen(function* () {
      const fx = yield* database(
        (attempt) => [noPrimary, shuttingDown][attempt - 1],
      );
      const request = yield* capture(fx.sink);
      yield* advance(PAST_THE_BOUND);
      const response = yield* Fiber.join(request);
      expect(response.status).toBe(200);
      expect(fx.state.attempts).toBe(3);
      expect(fx.pages.flat().map((row) => row.event)).toEqual(["signup"]);
    }),
);

it.effect.each([
  ["ECONNREFUSED", "connect ECONNREFUSED"],
  ["ECONNRESET", "read ECONNRESET"],
  ["57P02", "terminating connection because of crash of another server"],
  ["58000", "Internal error."],
  ["58000", "Server connection attempt failed: connection_refused"],
  ["", "Connection closed"],
  ["", "Connection closed during startup"],
] as const)(
  "tries the lookup again after a lost connection: %s %s",
  ([code, text]) =>
    Effect.gen(function* () {
      const failure =
        code === ""
          ? new SqlError({
              reason: new ConnectionError({
                cause: new Error(text),
                message: `PgConnection: ${text}`,
                operation: "query",
              }),
            })
          : reported(UnknownError, code, text);
      const fx = yield* database((attempt) =>
        attempt === 1 ? failure : undefined,
      );
      const request = yield* capture(fx.sink);
      yield* advance(PAST_THE_BOUND);
      expect((yield* Fiber.join(request)).status).toBe(200);
      expect(fx.state.attempts).toBe(2);
    }),
);

it.effect("stops at the first error that is not a lost connection", () =>
  Effect.gen(function* () {
    for (const failure of [missingTable, statementTimeout, unsupported]) {
      const fx = yield* database((attempt) =>
        attempt === 1 ? terminated : failure,
      );
      const request = yield* capture(fx.sink);
      yield* advance(PAST_THE_BOUND);
      const response = yield* Fiber.join(request);
      expect(response.status).toBe(503);
      expect(fx.state.attempts).toBe(2);
      expect(fx.pages).toEqual([]);
    }
  }),
);

it.effect(
  "answers the same 503 as an immediate failure once the failover bound has passed",
  () =>
    Effect.gen(function* () {
      const immediate = yield* database(() => missingTable);
      const reference = yield* capture(immediate.sink);
      yield* advance(STEP);
      const expected = yield* Fiber.join(reference);
      expect(immediate.state.attempts).toBe(1);

      const fx = yield* database(() => terminated);
      const request = yield* capture(fx.sink);
      yield* advance(Duration.subtract(PRIMARY_FAILOVER, STEP));
      expect(request.pollUnsafe()).toBeUndefined();
      yield* advance(PAST_THE_BOUND);
      const response = yield* Fiber.join(request);
      expect(response).toEqual(expected);
      expect(response.status).toBe(503);
      expect(fx.state.attempts).toBeGreaterThan(
        Duration.toMillis(PRIMARY_FAILOVER) /
          (Duration.toMillis(RECONNECT_SPACING) * 1.2),
      );
      expect(fx.pages).toEqual([]);
    }),
);
