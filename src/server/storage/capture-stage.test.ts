import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { PipelineError } from "../ingest/event-sink.ts";
import { timedAuthority } from "../ingest/lookup-budget.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { serve, testApp } from "../testing/app.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import { capturedLogs } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import type { Answer } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { when } from "../testing/when.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_stagetag";

const poolExhausted = new SqlError({
  reason: new UnknownError({
    cause: new Error("pool exhausted"),
    message: "PgClient: pool exhausted",
    operation: "query",
  }),
});

type Fault = "none" | "stall" | "fail" | "throw";

const setup = () => {
  const bucket = memoryBucket();
  const pages: StreamRecord[][] = [];
  const state: { lookup: Fault; send: "none" | "fail" | "slow" } = {
    lookup: "none",
    send: "none",
  };
  const calls = { lookups: 0, sends: 0 };
  const landing = Promise.withResolvers<void>();
  const query: Answer = (sql) => {
    expect(sql).toMatch(/from projects/u);
    calls.lookups += 1;
    if (state.lookup === "throw") {
      throw new Error("driver bug");
    }
    const wait = state.lookup === "stall" ? Effect.sleep(1600) : Effect.void;
    return wait.pipe(
      Effect.andThen(
        state.lookup === "fail" ? Effect.fail(poolExhausted) : Effect.void,
      ),
      Effect.andThen(tokenDigest(token)),
      Effect.map((digest) => [
        {
          id: "11",
          digest,
          erased: [],
          anonymizeIps: false,
          settings: { session_recording_opt_in: true },
          recordingSet: true,
          recordingOptIn: true,
        },
      ]),
      Effect.provide(WebCryptoLayer),
    );
  };
  const pg = scriptedPg(query);
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream({
      send(rows) {
        calls.sends += 1;
        if (state.send === "fail") {
          return Promise.reject(new TypeError("pipeline send rejected"));
        }
        if (state.send === "slow") {
          return landing.promise;
        }
        pages.push(rows);
        return Promise.resolve();
      },
    }),
    bucketReplayStore(bucket),
    undefined,
    { timeoutMs: 3000 },
  );
  return { sink, bucket, pages, state, calls, landing };
};

let seq = 0;
const recording = () => {
  seq++;
  return JSON.stringify({
    uuid: `0193f6d2-7c1e-7000-8000-${String(seq).padStart(12, "0")}`,
    event: "$snapshot",
    properties: {
      token,
      distinct_id: "customer-1",
      $session_id: `stagetag-session-${seq}`,
      $snapshot_data: [{ timestamp: Date.now(), type: 3, data: { source: 1 } }],
    },
  });
};
const plain = () => {
  seq++;
  return JSON.stringify({
    uuid: `0193f6d2-7c1e-7000-8000-${String(seq).padStart(12, "0")}`,
    event: "signup",
    properties: { token, distinct_id: "customer-1" },
  });
};

const post = (
  path: string,
  body: string,
  sink: ReturnType<typeof setup>["sink"],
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
      headers: [...response.headers.keys()],
      ms: (yield* Clock.currentTimeMillis) - started,
    };
  });

const failuresIn = (lines: readonly string[]) =>
  lines.filter((line) => line.includes("server_error")).join("\n");

layer(testApp)(
  "PipelineError stage tags (logged; responses unchanged)",
  (it) => {
    it.effect("timedAuthority tags its timeout as lookup:timeout", () =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(
          Effect.flip(timedAuthority(Effect.sleep(1600))),
        );
        yield* adjustWhenSleeping(1500);
        const error = yield* Fiber.join(pending);
        expect(error).toBeInstanceOf(PipelineError);
        expect(error).toMatchObject({
          status: 503,
          stage: "lookup",
          reason: "timeout",
        });
        expect(error.message).toBe("lookup:timeout");
      }),
    );

    it.effect("lookup past both 1.5 s budgets logs lookup:timeout", () =>
      Effect.gen(function* () {
        const logs = capturedLogs();
        const fx = setup();
        fx.state.lookup = "stall";
        const pending = yield* Effect.forkChild(
          logs.capture(post("/s/", recording(), fx.sink)),
        );
        yield* when(() => fx.calls.lookups === 1);
        yield* adjustWhenSleeping(1500);
        yield* adjustWhenSleeping(240);
        yield* when(() => fx.calls.lookups === 2);
        yield* adjustWhenSleeping(1500);
        const res = yield* Fiber.join(pending);
        expect(res).toMatchObject({ status: 503, body: "Service Unavailable" });
        expect(failuresIn(logs.lines)).toMatch(/"error":"lookup:timeout"/u);
        expect(fx.bucket.objects.size).toBe(0);
      }),
    );

    it.effect(
      "a lookup query error is never logged as a timeout or a send failure",
      () =>
        Effect.gen(function* () {
          const logs = capturedLogs();
          const fx = setup();
          fx.state.lookup = "fail";
          expect(
            (yield* logs.capture(post("/e/", plain(), fx.sink))).status,
          ).toBe(503);
          expect(failuresIn(logs.lines)).not.toMatch(/lookup:timeout|send:/u);
        }),
    );

    it.effect(
      "a send failure logs send:error, with the object already stored",
      () =>
        Effect.gen(function* () {
          const logs = capturedLogs();
          const fx = setup();
          fx.state.send = "fail";
          expect(
            (yield* logs.capture(post("/s/", recording(), fx.sink))).status,
          ).toBe(503);
          expect(failuresIn(logs.lines)).toMatch(/"error":"send:error"/u);
          expect(fx.bucket.objects.size).toBe(1);
        }),
    );

    it.effect("a send past its bound logs send:timeout", () =>
      Effect.gen(function* () {
        const logs = capturedLogs();
        const fx = setup();
        fx.state.send = "slow";
        yield* Effect.forkChild(
          Effect.andThen(
            Effect.sleep(3200),
            Effect.sync(() => {
              fx.landing.resolve();
            }),
          ),
        );
        const pending = yield* Effect.forkChild(
          logs.capture(post("/e/", plain(), fx.sink)),
        );
        yield* when(() => fx.calls.sends === 1);
        yield* adjustWhenSleeping(3000);
        const res = yield* Fiber.join(pending);
        expect(res.status).toBe(503);
        expect(res.ms).toBeGreaterThanOrEqual(2950);
        expect(res.ms).toBeLessThan(3150);
        expect(failuresIn(logs.lines)).toMatch(/"error":"send:timeout"/u);
      }),
    );

    it.effect("a 400 from a validation failure carries no stage", () =>
      Effect.gen(function* () {
        const fx = setup();
        const res = yield* post("/e/", "{", fx.sink);
        expect(res.status).toBe(400);
        expect(new PipelineError({ status: 400 }).message).toBe("");
      }),
    );
  },
);
