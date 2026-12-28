import { describe, expect, it } from "@effect/vitest";
import { Clock, Duration, Effect, Fiber } from "effect";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { serve, testApp } from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import type { Answer } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { CAPTURE_DEADLINE_MS } from "./send-bound.ts";
import type { StreamRecord } from "./stream-record.ts";

const POSTHOG_NODE_TIMEOUT_MS = 10_000;
const CANCEL_MS = 400;

type Read = number | { readonly lost: number } | "hung";

const noPrimary = new SqlError({
  reason: new ConnectionError({
    cause: Object.assign(new Error("no primary available for branch"), {
      code: "08P01",
    }),
    message: "PgConnection: Query failed",
    operation: "query",
  }),
});

const answer = (read: Read) => {
  if (read === "hung") {
    return Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep(CANCEL_MS)));
  }
  if (typeof read === "number") {
    return Effect.sleep(read);
  }
  return Effect.andThen(Effect.sleep(read.lost), Effect.fail(noPrimary));
};

const setup = (
  token: string,
  lookups: readonly Read[],
  stallMs: number,
  clock: Clock.Clock,
) => {
  const landed: StreamRecord[][] = [];
  const kept: Promise<unknown>[] = [];
  let calls = 0;
  const query: Answer = () => {
    const read = lookups[calls] ?? 0;
    calls++;
    return answer(read).pipe(
      Effect.andThen(tokenDigest(token)),
      Effect.map((digest) => [
        {
          id: "11",
          digest,
          erased: [],
          anonymizeIps: false,
          settings: {},
          recordingSet: false,
          recordingOptIn: null,
        },
      ]),
      Effect.provide(WebCryptoLayer),
    );
  };
  const pg = scriptedPg(query);
  const stream = {
    send: (rows: StreamRecord[]) =>
      Effect.runPromise(
        Effect.sync(() => {
          landed.push(rows);
        }).pipe(
          Effect.delay(stallMs),
          Effect.provideService(Clock.Clock, clock),
        ),
      ),
  };
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream(stream),
    bucketReplayStore(memoryBucket()),
    undefined,
    {
      keepAlive: (work) => {
        kept.push(work);
      },
    },
  );
  return { sink, landed, kept, calls: () => calls };
};

const event = (index: number, padding: number) => ({
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: "app:server_action",
  distinct_id: "user-1",
  properties: { padding: "x".repeat(padding) },
});

const capture = (
  token: string,
  sink: ReturnType<typeof setup>["sink"],
  events: readonly ReturnType<typeof event>[],
  clock: Clock.Clock,
) =>
  Effect.gen(function* () {
    const body = JSON.stringify({ api_key: token, batch: events });
    const started = performance.now();
    const response = yield* serve(
      new Request("https://openhawk.test/batch/", {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
      }),
      { sink, clock },
    );
    return { status: response.status, ms: performance.now() - started };
  }).pipe(Effect.provide(testApp));

const STEP = Duration.millis(25);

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

describe("capture deadline", () => {
  it.effect.each([
    ["after a retried slow lookup and a stalled send", [1700, 1300], 1, 25_000],
    ["when two stream batches each stall", [0], 2, 12_000],
    [
      "when the lookup retries through a failover and the send stalls",
      [{ lost: 500 }, { lost: 500 }, { lost: 500 }, 0],
      1,
      25_000,
    ],
  ] as const)(
    "answers 503 at 20 s %s",
    ([, lookups, batches, stallMs]) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const { sink, kept, calls } = setup(
          "phc_deadline_send",
          lookups,
          stallMs,
          clock,
        );
        const request = yield* Effect.forkChild(
          capture(
            "phc_deadline_send",
            sink,
            Array.from({ length: batches }, (_batch, index) =>
              event(index, 600_000),
            ),
            clock,
          ),
        );
        while (calls() === 0) {
          yield* settle;
        }
        yield* advance(Duration.millis(CAPTURE_DEADLINE_MS - 200));
        expect(request.pollUnsafe()).toBeUndefined();
        yield* advance(Duration.millis(400));
        expect(request.pollUnsafe()).toBeDefined();
        const answered = yield* Fiber.join(request);
        expect(answered.status).toBe(503);
        expect(calls()).toBe(lookups.length);
        expect(kept).toHaveLength(1);
      }),
    30_000,
  );

  it.effect(
    "answers 503 within posthog-node's timeout when reads hang through a failover",
    () =>
      Effect.gen(function* () {
        const token = "phc_deadline_hung";
        const { sink, landed, calls } = setup(
          token,
          [
            "hung",
            { lost: 1400 },
            { lost: 1400 },
            { lost: 900 },
            "hung",
            "hung",
          ],
          0,
          yield* Clock.Clock,
        );
        const request = yield* Effect.forkChild(
          capture(token, sink, [event(5, 10)], yield* Clock.Clock),
        );
        while (calls() === 0) {
          yield* settle;
        }
        yield* advance(
          Duration.millis(POSTHOG_NODE_TIMEOUT_MS - Duration.toMillis(STEP)),
        );
        expect(request.pollUnsafe()).toBeDefined();
        const answered = yield* Fiber.join(request);
        expect(answered.status).toBe(503);
        expect(calls()).toBe(6);
        expect(landed).toEqual([]);
      }),
    30_000,
  );
});
