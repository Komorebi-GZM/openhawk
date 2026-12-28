import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { serve, testApp } from "../testing/app.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import { logged, quietly } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { when } from "../testing/when.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { CAPTURE_DEADLINE_MS } from "./send-bound.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_sendstall";
const EMAIL = "alice@example.com";

const stallingStream = (until: number, fail: boolean) =>
  Effect.gen(function* () {
    const landing = Promise.withResolvers<void>();
    yield* Effect.forkChild(
      Effect.andThen(
        Effect.sleep(until),
        Effect.sync(() => {
          landing.resolve();
        }),
      ),
    );
    const landed: StreamRecord[][] = [];
    const sent = { count: 0 };
    const stream = {
      send(rows: StreamRecord[]) {
        sent.count += 1;
        return landing.promise.then(() => {
          if (fail) {
            throw new Error(`Network connection lost. ${EMAIL}`);
          }
          landed.push(structuredClone(rows));
        });
      },
    };
    return { stream, landed, sent };
  });

const sinkOf = (
  stream: Parameters<typeof pipelineEventStream>[0],
  kept: Promise<unknown>[] = [],
) => {
  const pg = scriptedPg((sql) => {
    expect(sql).toMatch(/from projects/u);
    return tokenDigest(token).pipe(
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
  });
  return pipelineEventSink(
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
};

const setup = (until: number, fail: boolean) =>
  Effect.map(stallingStream(until, fail), ({ stream, landed, sent }) => {
    const kept: Promise<unknown>[] = [];
    return { sink: sinkOf(stream, kept), landed, kept, sent };
  });

const STEP_MS = 50;

let seq = 0;
const nextUuid = () => {
  seq++;
  return `0193f6d2-7c1e-7000-8000-${String(seq).padStart(12, "0")}`;
};

const batchBody = () =>
  JSON.stringify({
    api_key: token,
    batch: [
      {
        uuid: nextUuid(),
        event: "app:server_action_1",
        distinct_id: "user-1",
        properties: {},
      },
    ],
  });

const webBody = () =>
  JSON.stringify([
    {
      uuid: nextUuid(),
      event: "$pageview",
      properties: { token, distinct_id: "user-2" },
    },
  ]);

const post = (
  path: "/batch/" | "/e/",
  body: string,
  sink: Effect.Success<ReturnType<typeof setup>>["sink"],
) =>
  Effect.gen(function* () {
    const request = new Request(`https://openhawk.test${path}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(body).byteLength),
      },
    });
    const started = yield* Clock.currentTimeMillis;
    const response = yield* serve(request, { sink });
    return {
      status: response.status,
      body: yield* Effect.promise(() => response.text()),
      retryAfter: response.headers.get("retry-after"),
      ms: (yield* Clock.currentTimeMillis) - started,
    };
  });

const LogLine = Schema.fromJsonString(
  Schema.Struct({ level: Schema.String, message: Schema.Unknown }),
);

const lateLines = (lines: readonly string[]) =>
  lines
    .filter((line) => line.includes("after its timeout"))
    .map((line) => Schema.decodeSync(LogLine)(line));

layer(testApp)("capture: the stream send bound", (it) => {
  it("is 20 s", () => {
    expect(CAPTURE_DEADLINE_MS).toBe(20_000);
  });

  it.effect("answers 200 to a burst during a 3.4 s stream stall", () =>
    quietly(
      Effect.gen(function* () {
        const offsets = [
          0, 201, 267, 293, 313, 313, 377, 424, 483, 611, 629, 641, 722, 809,
        ];
        const { sink, landed, kept, sent } = yield* setup(3400, false);
        const burst = yield* Effect.forkChild(
          Effect.forEach(
            offsets,
            (offset, index) =>
              Effect.andThen(
                Effect.sleep(offset),
                post(
                  index % 2 === 0 ? "/batch/" : "/e/",
                  index % 2 === 0 ? batchBody() : webBody(),
                  sink,
                ),
              ),
            { concurrency: "unbounded" },
          ),
        );
        for (const [index, offset] of offsets.entries()) {
          yield* TestClock.adjust(offset - (yield* Clock.currentTimeMillis));
          yield* when(() => sent.count > index);
        }
        yield* TestClock.adjust(3400 - (yield* Clock.currentTimeMillis));
        const answers = yield* Fiber.join(burst);
        expect(answers.map(({ status }) => status)).toEqual(
          offsets.map(() => 200),
        );
        expect(answers[0]?.ms).toBeGreaterThan(3000);
        expect(landed).toHaveLength(offsets.length);
        expect(kept).toHaveLength(0);
      }),
    ),
  );

  it.effect("a send that stalls just under the bound is accepted", () =>
    quietly(
      Effect.gen(function* () {
        const { sink, landed, kept, sent } = yield* setup(
          CAPTURE_DEADLINE_MS - 400,
          false,
        );
        const pending = yield* Effect.forkChild(
          post("/batch/", batchBody(), sink),
        );
        yield* when(() => sent.count === 1);
        yield* adjustWhenSleeping(CAPTURE_DEADLINE_MS - 400);
        const answer = yield* Fiber.join(pending);
        expect(answer).toMatchObject({ status: 200 });
        expect(answer.ms).toBeGreaterThan(CAPTURE_DEADLINE_MS - 500);
        expect(landed).toHaveLength(1);
        expect(kept).toHaveLength(0);
      }),
    ),
  );

  it.effect(
    "a send that stalls past the bound answers 503 and logs when it lands",
    () =>
      logged((logs) =>
        Effect.gen(function* () {
          const { sink, landed, kept, sent } = yield* setup(
            CAPTURE_DEADLINE_MS + 400,
            false,
          );
          const pending = yield* Effect.forkChild(post("/e/", webBody(), sink));
          yield* when(() => sent.count === 1);
          yield* adjustWhenSleeping(CAPTURE_DEADLINE_MS);
          const answer = yield* Fiber.join(pending);
          expect(answer).toMatchObject({
            status: 503,
            body: "Service Unavailable",
            retryAfter: "1",
          });
          expect(answer.ms).toBeGreaterThanOrEqual(CAPTURE_DEADLINE_MS - 50);
          expect(answer.ms).toBeLessThan(CAPTURE_DEADLINE_MS + 400);
          expect(landed).toHaveLength(0);
          expect(kept).toHaveLength(1);
          expect(
            yield* Effect.promise(() =>
              Promise.race([...kept, Promise.resolve("still sending")]),
            ),
          ).toBe("still sending");
          yield* TestClock.adjust(400);
          yield* Effect.promise(() => Promise.all(kept));
          expect(sent.count).toBe(1);
          expect(landed).toHaveLength(1);
          expect(lateLines(logs)).toEqual([
            {
              level: "WARN",
              message: [
                "capture send landed after its timeout",
                { stage: "send:late", ms: CAPTURE_DEADLINE_MS + 400, rows: 1 },
              ],
            },
          ]);
          expect(logs.some((line) => line.includes("send:timeout"))).toBe(true);
        }),
      ),
  );

  it.effect("a send that fails after the bound is logged as failed", () =>
    logged((logs) =>
      Effect.gen(function* () {
        const { sink, landed, kept, sent } = yield* setup(
          CAPTURE_DEADLINE_MS + 400,
          true,
        );
        const pending = yield* Effect.forkChild(post("/e/", webBody(), sink));
        yield* when(() => sent.count === 1);
        yield* adjustWhenSleeping(CAPTURE_DEADLINE_MS);
        expect(yield* Fiber.join(pending)).toMatchObject({ status: 503 });
        expect(kept).toHaveLength(1);
        yield* TestClock.adjust(400);
        yield* Effect.promise(() => Promise.all(kept));
        expect(sent.count).toBe(1);
        expect(landed).toHaveLength(0);
        expect(lateLines(logs)).toEqual([
          {
            level: "WARN",
            message: [
              "capture send failed after its timeout",
              {
                stage: "send:late-error",
                ms: CAPTURE_DEADLINE_MS + 400,
                rows: 1,
                reason: "EventStreamUnavailable.Error",
                error: "Network connection lost",
              },
            ],
          },
        ]);
        expect(logs.join("\n")).not.toContain(EMAIL);
      }),
    ),
  );

  it.effect(
    "a send that keeps failing answers 503 at the bound, logs why and keeps nothing alive",
    () =>
      logged((logs) =>
        Effect.gen(function* () {
          const { sink, landed, kept, sent } = yield* setup(0, true);
          const pending = yield* Effect.forkChild(
            post("/batch/", batchBody(), sink),
          );
          while (pending.pollUnsafe() === undefined) {
            yield* TestClock.withLive(Effect.sleep("5 millis"));
            yield* TestClock.adjust(CAPTURE_DEADLINE_MS / 40);
          }
          const answer = yield* Fiber.join(pending);
          expect(answer).toMatchObject({
            status: 503,
            retryAfter: "1",
            ms: CAPTURE_DEADLINE_MS,
          });
          expect(sent.count).toBeGreaterThan(5);
          expect(landed).toHaveLength(0);
          expect(kept).toHaveLength(0);
          const lines = logs.join("\n");
          expect(lines).toContain("PipelineError.send.EventStreamUnavailable");
          expect(lines).toContain('"error":"Network connection lost"');
          expect(lines).not.toContain(EMAIL);
        }),
      ),
  );

  it.effect("waits longer after each failure, up to 2 s", () =>
    quietly(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const tries: number[] = [];
        const sink = sinkOf({
          send: () => {
            tries.push(clock.currentTimeMillisUnsafe());
            return Promise.reject(new Error("Network connection lost."));
          },
        });
        const pending = yield* Effect.forkChild(
          post("/batch/", batchBody(), sink),
        );
        while (pending.pollUnsafe() === undefined) {
          yield* TestClock.withLive(Effect.sleep("2 millis"));
          yield* TestClock.adjust(STEP_MS);
        }
        const pauses = tries
          .slice(1)
          .map((at, index) => at - (tries[index] ?? at));
        expect(pauses.length).toBeGreaterThan(5);
        for (const [index, pause] of pauses.entries()) {
          const expected = Math.min(250 * 2 ** index, 2000);
          expect(pause).toBeGreaterThanOrEqual(expected * 0.8);
          expect(pause).toBeLessThanOrEqual(expected * 1.2 + STEP_MS);
        }
      }),
    ),
  );

  it.effect("logs a timeout when the last send of several hangs", () =>
    logged((logs) =>
      Effect.gen(function* () {
        const sent = { count: 0 };
        const sink = sinkOf({
          send: () => {
            sent.count += 1;
            return sent.count === 1
              ? Promise.reject(new Error("Network connection lost."))
              : Promise.withResolvers<void>().promise;
          },
        });
        const pending = yield* Effect.forkChild(
          post("/batch/", batchBody(), sink),
        );
        while (pending.pollUnsafe() === undefined) {
          yield* TestClock.withLive(Effect.sleep("5 millis"));
          yield* TestClock.adjust(CAPTURE_DEADLINE_MS / 40);
        }
        expect(yield* Fiber.join(pending)).toMatchObject({ status: 503 });
        expect(sent.count).toBe(2);
        const failure = logs.find((line) => line.includes("server_error"));
        expect(failure).toContain('"error":"send:timeout"');
      }),
    ),
  );
});
