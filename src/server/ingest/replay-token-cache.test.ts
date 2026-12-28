import { expect, layer } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { testApp } from "../testing/app.ts";
import { whenSleeping } from "../testing/clock.ts";
import { quietly } from "../testing/logs.ts";
import {
  tick,
  other,
  plain,
  post,
  recordingInfos,
  setup,
  snapshot,
  token,
} from "../testing/replay-token-cache.ts";
import { throughFailover } from "../testing/token-isolate.ts";

layer(testApp)("/s/ uses the token cache", (it) => {
  it.effect.each(["/e/", "/s/"])(
    "retries one timed-out lookup on %s before writing exactly once",
    (path) =>
      Effect.gen(function* test() {
        const fx = setup();
        fx.db.stall = { ms: 1600, uninterruptible: false };
        const response = yield* Effect.forkChild(
          post(
            path,
            path === "/s/" ? snapshot("s-recovered") : plain(),
            fx.sink,
          ),
        );
        yield* whenSleeping(2);
        yield* TestClock.adjust(400);
        fx.db.stall = { ms: 0, uninterruptible: false };
        yield* throughFailover;
        expect(yield* Fiber.join(response)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(fx.queries).toHaveLength(2);
        expect(fx.pages.flat()).toHaveLength(1);
        expect(fx.bucket.objects.size).toBe(path === "/s/" ? 1 : 0);
      }),
  );
  it.effect(
    "cold /s/: one query answers the project and the session's erasure; repeats and /e/ are served from the cache",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        expect(yield* post("/s/", snapshot("s-a"), fx.sink)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(fx.queries).toEqual(["recording"]);
        expect(fx.bucket.objects.size).toBe(1);
        expect(yield* post("/s/", snapshot("s-a"), fx.sink)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(yield* post("/e/", plain(), fx.sink)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(fx.queries).toEqual(["recording"]);
        expect(fx.bucket.objects.size).toBe(2);
        expect(recordingInfos(fx.pages)).toHaveLength(2);
      }),
  );

  it.effect(
    "a cached row with a new session costs one erasure-only query, then none",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        expect((yield* post("/e/", plain(), fx.sink)).status).toBe(200);
        expect(yield* post("/s/", snapshot("s-b"), fx.sink)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(yield* post("/s/", snapshot("s-b"), fx.sink)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(fx.queries).toEqual(["analytics", "erasures"]);
        const batch = [snapshot("s-b"), snapshot("s-c")];
        expect((yield* post("/s/", batch, fx.sink)).status).toBe(200);
        expect(fx.queries).toEqual(["analytics", "erasures", "erasures"]);
        expect(fx.bucket.objects.size).toBe(4);
      }),
  );

  it.effect("warm cache serves /s/ through a lookup stall", () =>
    quietly(
      Effect.gen(function* test() {
        const fx = setup();
        expect((yield* post("/s/", snapshot("s-warm"), fx.sink)).status).toBe(
          200,
        );
        const before = fx.queries.length;
        fx.db.stall = { ms: 4000, uninterruptible: true };
        const res = yield* post("/s/", snapshot("s-warm"), fx.sink);
        expect(res).toMatchObject({ status: 200, project: "11" });
        expect(res.ms).toBeLessThan(1000);
        expect(fx.queries.length).toBe(before);
        expect(fx.bucket.objects.size).toBe(2);
      }),
    ),
  );

  it.effect(
    "cold /s/ during a persistent stall returns 503 after two bounded reads without storing data",
    () =>
      quietly(
        Effect.gen(function* test() {
          const fx = setup();
          fx.db.stall = { ms: 1600, uninterruptible: false };
          const pending = yield* Effect.forkChild(
            post("/s/", snapshot("s-cold"), fx.sink),
          );
          yield* throughFailover;
          const res = yield* Fiber.join(pending);
          expect(res).toMatchObject({
            status: 503,
            body: "Service Unavailable",
            retryAfter: "1",
            project: null,
          });
          expect(res.ms).toBeGreaterThanOrEqual(2950);
          expect(res.ms).toBeLessThan(4100);
          expect(fx.bucket.objects.size).toBe(0);
          expect(fx.pages).toHaveLength(0);
          fx.db.stall = { ms: 0, uninterruptible: false };
          expect((yield* post("/s/", snapshot("s-cold"), fx.sink)).status).toBe(
            200,
          );
          expect(fx.queries).toEqual(["recording", "recording", "recording"]);
        }),
      ),
  );

  it.effect(
    "cold /s/ behind a stall that cannot be interrupted still answers 503 after two bounded reads",
    () =>
      quietly(
        Effect.gen(function* test() {
          const fx = setup();
          fx.db.stall = { ms: 6000, uninterruptible: true };
          const pending = yield* Effect.forkChild(
            post("/s/", snapshot("s-pool"), fx.sink),
          );
          yield* throughFailover;
          const res = yield* Fiber.join(pending);
          expect(res).toMatchObject({ status: 503, project: null });
          expect(res.ms).toBeGreaterThanOrEqual(2950);
          expect(res.ms).toBeLessThan(4100);
          expect(fx.bucket.objects.size).toBe(0);
        }),
      ),
  );

  it.effect(
    "a new session's erasure query during a stall fails within the budget; the cached row is kept",
    () =>
      quietly(
        Effect.gen(function* test() {
          const fx = setup();
          expect((yield* post("/e/", plain(), fx.sink)).status).toBe(200);
          fx.db.stall = { ms: 1600, uninterruptible: false };
          const pending = yield* Effect.forkChild(
            post("/s/", snapshot("s-new"), fx.sink),
          );
          yield* throughFailover;
          const res = yield* Fiber.join(pending);
          expect(res).toMatchObject({ status: 503, project: null });
          expect(res.ms).toBeLessThan(4100);
          expect(yield* post("/e/", plain(), fx.sink)).toMatchObject({
            status: 200,
            project: "11",
          });
          expect(fx.queries).toEqual(["analytics", "erasures", "erasures"]);
        }),
      ),
  );

  it.effect("row and erasure answers expire at 30 s, not before", () =>
    Effect.gen(function* test() {
      const fx = setup();
      expect((yield* post("/s/", snapshot("s-exp"), fx.sink)).status).toBe(200);
      yield* tick(29_999);
      expect((yield* post("/s/", snapshot("s-exp"), fx.sink)).status).toBe(200);
      expect(fx.queries).toEqual(["recording"]);
      yield* tick(1);
      expect((yield* post("/s/", snapshot("s-exp"), fx.sink)).status).toBe(200);
      expect(fx.queries).toEqual(["recording", "recording"]);
    }),
  );

  it.effect(
    "an erasure answer filled by the erasure-only path also expires 30 s after its own lookup started",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        expect((yield* post("/e/", plain(), fx.sink)).status).toBe(200);
        yield* tick(10_000);
        expect((yield* post("/s/", snapshot("s-late"), fx.sink)).status).toBe(
          200,
        );
        yield* tick(19_999);
        expect((yield* post("/s/", snapshot("s-late"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.queries).toEqual(["analytics", "erasures"]);
        yield* tick(1);
        expect((yield* post("/s/", snapshot("s-late"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.queries).toEqual(["analytics", "erasures", "recording"]);
      }),
  );
});

layer(testApp, { excludeTestServices: true })(
  "paths that keep the uncached lookup",
  (it) => {
    it.effect(
      "a two-token replay write (not reachable over /s/, which takes one token) uses lookupProjects every time",
      () =>
        Effect.gen(function* test() {
          const fx = setup();
          const date = new Date().toISOString();
          const item = (key: string, session: string, seqNo: number) => ({
            event: "$snapshot",
            token: key,
            uuid: `0193f6d2-7c1e-7000-8000-9${String(seqNo).padStart(11, "0")}`,
            timestamp: date,
            receivedAt: date,
            distinctId: "u",
            properties: {
              $session_id: session,
              $snapshot_data: [
                { timestamp: Date.parse(date), type: 3, data: { source: 1 } },
              ],
            },
          });
          const write = fx.sink.write(
            [item(token, "s-m1", 1), item(other, "s-m2", 2)],
            { replay: true },
          );
          yield* write;
          yield* write;
          expect(fx.queries).toEqual(["projects", "projects"]);
          expect(fx.bucket.objects.size).toBe(2);
        }),
    );
  },
);
