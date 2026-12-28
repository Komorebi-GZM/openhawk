import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { serve, testApp } from "../testing/app.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import { logged, quietly } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import type { Blobs } from "./blobs.ts";
import { BlobUnavailable } from "./blobs.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import {
  bucketReplayStore,
  chunkKey,
  ReplayStoreError,
} from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_putretry";

type PutStep = "ok" | "fail" | "hang";

const scriptedBucket = (steps: PutStep[], clock: Clock.Clock) => {
  const inner = memoryBucket();
  const puts: { key: string; at: number }[] = [];
  const bucket: Blobs = {
    ...inner,
    put: (key, value) =>
      Effect.suspend(() => {
        puts.push({ key, at: clock.currentTimeMillisUnsafe() });
        const step = steps.shift() ?? "ok";
        if (step === "fail") {
          return Effect.fail(
            new BlobUnavailable({ cause: new Error("r2 put 500") }),
          );
        }
        if (step === "hang") {
          return Effect.never;
        }
        return inner.put(key, value);
      }),
  };
  return { bucket, objects: inner.objects, puts };
};

const setup = (
  steps: PutStep[],
  clock: Clock.Clock,
  attemptMs?: number,
  deadlines?: (number | undefined)[],
) => {
  const { bucket, objects, puts } = scriptedBucket(steps, clock);
  const pages: StreamRecord[][] = [];
  const pg = scriptedPg((sql) => {
    expect(sql).toMatch(/from projects/u);
    return tokenDigest(token).pipe(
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
  });
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream({
      send(rows) {
        pages.push(rows);
        return Promise.resolve();
      },
    }),
    ((store) =>
      deadlines === undefined
        ? store
        : {
            ...store,
            put: (
              chunk: Parameters<typeof store.put>[0],
              deadline?: number,
            ) => {
              deadlines.push(deadline);
              return store.put(chunk, deadline);
            },
          })(
      attemptMs === undefined
        ? bucketReplayStore(bucket)
        : bucketReplayStore(bucket, undefined, undefined, attemptMs),
    ),
  );
  return { sink, objects, puts, pages };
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
      $session_id: `putretry-session-${seq}`,
      $snapshot_data: [{ timestamp: Date.now(), type: 3, data: { source: 1 } }],
    },
  });
};

const post = (body: string, sink: ReturnType<typeof setup>["sink"]) =>
  Effect.gen(function* () {
    const request = new Request("https://openhawk.test/s/", {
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

layer(testApp)("replay PUT: one bounded retry", (it) => {
  it.effect(
    "R2 put fails once then succeeds: 200, one object, metadata sent, first failure logged with its stage",
    () =>
      logged((logs) =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const fx = setup(["fail"], clock);
          const res = yield* post(recording(), fx.sink);
          expect(res).toMatchObject({ status: 200 });
          expect(fx.puts).toHaveLength(2);
          expect(fx.puts[0]?.key).toBe(fx.puts[1]?.key);
          expect(fx.objects.size).toBe(1);
          expect(fx.pages).toHaveLength(1);
          const info = fx.pages[0]?.find(
            (row) => row.event === "$recording_info",
          );
          const properties: unknown = JSON.parse(String(info?.properties));
          expect(properties).toMatchObject({ objectKey: fx.puts[0]?.key });
          const warned = logs.filter((line) =>
            line.includes("replay put failed, retrying once"),
          );
          expect(warned).toHaveLength(1);
          expect(warned[0]).toContain("r2put");
          expect(warned[0]).toContain("error");
        }),
      ),
  );

  it.effect(
    "R2 put fails twice: 503 text, retry-after 1, no object, nothing sent",
    () =>
      logged((logs) =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const fx = setup(["fail", "fail"], clock);
          const res = yield* post(recording(), fx.sink);
          expect(res).toMatchObject({
            status: 503,
            body: "Service Unavailable",
            retryAfter: "1",
          });
          expect(fx.puts).toHaveLength(2);
          expect(fx.objects.size).toBe(0);
          expect(fx.pages).toHaveLength(0);
          expect(
            logs.filter((line) =>
              line.includes("replay put failed, retrying once"),
            ),
          ).toHaveLength(1);
          expect(
            logs.some(
              (line) =>
                line.includes("server_error") &&
                line.includes("ReplayStoreError"),
            ),
          ).toBe(true);
        }),
      ),
  );

  it.effect(
    "a hanging first PUT is abandoned at the attempt timeout through the capture route",
    () =>
      logged((logs) =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const fx = setup(["hang"], clock, 300);
          const pending = yield* Effect.forkChild(post(recording(), fx.sink));
          yield* adjustWhenSleeping(300);
          const res = yield* Fiber.join(pending);
          expect(res).toMatchObject({ status: 200 });
          expect(fx.puts).toHaveLength(2);
          const gap = (fx.puts[1]?.at ?? 0) - (fx.puts[0]?.at ?? 0);
          expect(gap).toBeGreaterThanOrEqual(290);
          expect(gap).toBeLessThan(1500);
          expect(fx.objects.size).toBe(1);
          const warned = logs.filter((line) =>
            line.includes("replay put failed, retrying once"),
          );
          expect(warned).toHaveLength(1);
          expect(warned[0]).toContain("timeout");
        }),
      ),
  );

  it.effect(
    "two hanging PUTs: 503 after about two attempt timeouts, not the 15 s replay bound",
    () =>
      quietly(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const fx = setup(["hang", "hang"], clock, 300);
          const pending = yield* Effect.forkChild(post(recording(), fx.sink));
          yield* adjustWhenSleeping(300);
          yield* adjustWhenSleeping(300);
          const res = yield* Fiber.join(pending);
          expect(res).toMatchObject({
            status: 503,
            body: "Service Unavailable",
          });
          expect(fx.puts).toHaveLength(2);
          expect(res.ms).toBeGreaterThanOrEqual(590);
          expect(res.ms).toBeLessThan(3000);
          expect(fx.objects.size).toBe(0);
          expect(fx.pages).toHaveLength(0);
        }),
      ),
  );

  it.effect(
    "never retries more than once, and a healthy PUT is attempted once",
    () =>
      quietly(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const healthy = setup([], clock);
          expect((yield* post(recording(), healthy.sink)).status).toBe(200);
          expect(healthy.puts).toHaveLength(1);
          const broken = setup(["fail", "fail", "fail"], clock);
          expect((yield* post(recording(), broken.sink)).status).toBe(503);
          expect(broken.puts).toHaveLength(2);
        }),
      ),
  );

  it.effect("the attempt timeout fires inside an uninterruptible region", () =>
    quietly(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const { bucket, objects, puts } = scriptedBucket(["hang"], clock);
        const store = bucketReplayStore(bucket, undefined, undefined, 200);
        const chunk = {
          projectId: 7,
          sessionId: "s-2",
          startMs: 1,
          endMs: 2,
          uuid: "0193f6d2-7c1e-7000-8000-000000000002",
          body: '{"type":3}\n',
        };
        const started = yield* Clock.currentTimeMillis;
        const pending = yield* Effect.forkChild(
          Effect.uninterruptible(store.put(chunk)),
        );
        yield* adjustWhenSleeping(200);
        yield* Fiber.join(pending);
        expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(1000);
        expect(puts).toHaveLength(2);
        expect(objects.size).toBe(1);
      }),
    ),
  );

  it.effect(
    "the retried PUT writes the same content-addressed key and bytes",
    () =>
      quietly(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const { bucket, objects, puts } = scriptedBucket(["fail"], clock);
          const store = bucketReplayStore(bucket);
          const chunk = {
            projectId: 7,
            sessionId: "s-1",
            startMs: 1,
            endMs: 2,
            uuid: "0193f6d2-7c1e-7000-8000-000000000001",
            body: '{"type":3}\n',
          };
          yield* store.put(chunk);
          expect(puts.map(({ key }) => key)).toEqual([
            chunkKey(chunk),
            chunkKey(chunk),
          ]);
          expect([...objects.keys()]).toEqual([chunkKey(chunk)]);
          const twice = scriptedBucket(["fail", "fail"], clock);
          const failure = yield* Effect.flip(
            bucketReplayStore(twice.bucket).put(chunk),
          );
          expect(failure).toBeInstanceOf(ReplayStoreError);
        }),
      ),
  );

  it.effect(
    "no retry when less than one attempt is left before the deadline",
    () =>
      logged((logs) =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const chunk = {
            projectId: 7,
            sessionId: "s-3",
            startMs: 1,
            endMs: 2,
            uuid: "0193f6d2-7c1e-7000-8000-000000000003",
            body: '{"type":3}\n',
          };
          const tight = scriptedBucket(["fail"], clock);
          const failure = yield* Effect.flip(
            bucketReplayStore(tight.bucket, undefined, undefined, 300).put(
              chunk,
              performance.now() + 250,
            ),
          );
          expect(failure).toBeInstanceOf(ReplayStoreError);
          expect(tight.puts).toHaveLength(1);
          expect(
            logs.some(
              (line) =>
                line.includes("no time left to retry") &&
                line.includes("r2put"),
            ),
          ).toBe(true);
          const roomy = scriptedBucket(["fail"], clock);
          yield* bucketReplayStore(roomy.bucket, undefined, undefined, 300).put(
            chunk,
            performance.now() + 1000,
          );
          expect(roomy.puts).toHaveLength(2);
        }),
      ),
  );

  it.effect("ten sessions in one /s/ request share one 15 s deadline", () =>
    quietly(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const deadlines: (number | undefined)[] = [];
        const fx = setup([], clock, undefined, deadlines);
        const before = performance.now();
        const batch = Array.from({ length: 10 }, (): unknown =>
          JSON.parse(recording()),
        );
        expect((yield* post(JSON.stringify(batch), fx.sink)).status).toBe(200);
        expect(deadlines).toHaveLength(10);
        expect(new Set(deadlines).size).toBe(1);
        const deadline = deadlines[0] ?? 0;
        expect(deadline - before).toBeGreaterThan(14_000);
        expect(deadline - before).toBeLessThan(15_000 + 1000);
        expect(fx.objects.size).toBe(10);
      }),
    ),
  );
});
