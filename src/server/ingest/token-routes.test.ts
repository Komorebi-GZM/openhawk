import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { call, testApp } from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { settle, throughFailover } from "../testing/token-isolate.ts";
import { tokenDigest } from "./project-tokens.ts";
import { fixture, layer as pgLayer, row } from "./token-fixture.ts";

layer(testApp)((it) => {
  it.effect(
    "analytics, flags, config and replay share digest only within scope; replay's opt-in and erasure answers expire with it",
    () =>
      Effect.gen(function* () {
        const token = "phc_a";
        const key = yield* tokenDigest(token).pipe(
          Effect.provide(WebCryptoLayer),
        );
        const { cache, tick } = fixture();
        let calls = 0;
        let optIn = false;
        const pg = pgLayer((sql) =>
          Effect.sync(() => {
            calls++;
            if (!sql.includes("from projects")) {
              return [{ sessionId: "demo" }];
            }
            const replay = sql.includes("replay_erasures");
            return [
              {
                ...row("1", key),
                settings: { session_recording_opt_in: optIn },
                ...(replay ? { erased: ["demo"] } : {}),
              },
            ];
          }),
        );
        const bucket = memoryBucket();
        const sent: StreamRecord[] = [];
        const sink = pipelineEventSink(
          { database: pg, tokens: cache },
          pipelineEventStream({
            send(rows) {
              sent.push(...rows);
              return Promise.resolve();
            },
          }),
          bucketReplayStore(bucket),
        );
        const post = (path: string, body: object) =>
          call(
            path,
            { method: "POST", body: JSON.stringify(body) },
            { database: pg, sink, tokens: cache },
          );
        expect(
          (yield* post("/e/", {
            event: "click",
            properties: { token, distinct_id: "u" },
          })).status,
        ).toBe(200);
        expect(
          (yield* post("/flags/", { token, distinct_id: "u" })).status,
        ).toBe(200);
        const config = yield* call(
          "/array/phc_a/config",
          {},
          { database: pg, sink, tokens: cache },
        );
        expect(config.status).toBe(200);
        expect(calls).toBe(1);
        yield* call(
          "/array/phc_a/config",
          {},
          { database: pg, sink, tokens: freshTokens() },
        );
        expect(calls).toBe(2);
        const date = "2026-01-01T00:00:00.000Z";
        const snapshot = {
          event: "$snapshot",
          token,
          uuid: "0193f6d2-7c1e-7000-8000-000000000005",
          timestamp: date,
          receivedAt: date,
          distinctId: "u",
          properties: {
            $session_id: "demo",
            $snapshot_data: [{ timestamp: Date.parse(date) }],
          },
        };
        yield* sink.write([snapshot], { replay: true });
        expect(sent).toHaveLength(1);
        expect(calls).toBe(3);
        optIn = true;
        yield* sink.write([snapshot], { replay: true });
        expect(calls).toBe(3);
        expect(sent).toHaveLength(1);
        yield* tick(30_000);
        yield* sink.write([snapshot], { replay: true });
        expect(calls).toBe(4);
        expect(sent[1]?.distinct_id).toBe("$cleanup");
        expect(bucket.objects.size).toBe(0);
      }),
  );
  it.effect(
    "answers a hung read at its time limit inside the real uninterruptible HTTP routes, and keeps the request alive for the cleanup",
    () =>
      Effect.gen(function* test() {
        const token = "phc_a";
        const key = yield* tokenDigest(token).pipe(
          Effect.provide(WebCryptoLayer),
        );
        const run = (path: string) =>
          Effect.gen(function* attempt() {
            let calls = 0;
            let sent = 0;
            let finalized = 0;
            const kept: Promise<unknown>[] = [];
            const tokens = freshTokens();
            const database = pgLayer((sql) => {
              expect(sql.trim().startsWith("select ")).toBe(true);
              calls++;
              if (calls > 2) {
                return Effect.succeed([]);
              }
              return Effect.sleep("4 seconds").pipe(
                Effect.as([row("1", key)]),
                Effect.ensuring(
                  Effect.andThen(
                    Effect.sleep("5 seconds"),
                    Effect.sync(() => {
                      finalized++;
                    }),
                  ),
                ),
              );
            });
            const bucket = memoryBucket();
            const sink = pipelineEventSink(
              { database, tokens },
              pipelineEventStream({
                send() {
                  sent++;
                  return Promise.resolve();
                },
              }),
              bucketReplayStore(bucket),
            );
            const request = () =>
              call(
                path,
                {
                  method: "POST",
                  body: JSON.stringify(
                    path === "/s/"
                      ? {
                          event: "$snapshot",
                          properties: {
                            token,
                            distinct_id: "u",
                            $session_id: "demo",
                            $snapshot_data: [
                              { timestamp: Date.now(), data: "test" },
                            ],
                          },
                        }
                      : {
                          token,
                          distinct_id: "u",
                          event: "click",
                          properties: { token, distinct_id: "u" },
                        },
                  ),
                },
                {
                  database,
                  sink,
                  tokens,
                  keepAlive: (work) => {
                    kept.push(work);
                  },
                },
              );
            const start = yield* Clock.currentTimeMillis;
            const pending = yield* Effect.forkChild(request());
            yield* throughFailover;
            const response = yield* Fiber.join(pending);
            const elapsed = (yield* Clock.currentTimeMillis) - start;
            expect(response.status).toBe(503);
            expect(response.headers["retry-after"]).toBe("1");
            expect(elapsed).toBeGreaterThanOrEqual(2900);
            expect(elapsed).toBeLessThan(4100);
            expect(finalized).toBe(0);
            const cleanedUp = yield* Effect.forkChild(
              Effect.map(
                Effect.promise(() => Promise.all(kept)),
                () => finalized,
              ),
            );
            yield* settle;
            yield* TestClock.adjust("5 seconds");
            expect(yield* Fiber.join(cleanedUp)).toBe(2);
            yield* request();
            expect(calls).toBe(3);
            expect(sent).toBe(0);
            expect(bucket.objects.size).toBe(0);
          });
        yield* run("/e/");
        yield* run("/flags/?v=2");
        yield* run("/s/");
      }),
  );
});
