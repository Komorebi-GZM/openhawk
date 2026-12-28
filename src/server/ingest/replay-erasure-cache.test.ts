import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { testApp } from "../testing/app.ts";
import { whenSleeping } from "../testing/clock.ts";
import { quietly } from "../testing/logs.ts";
import type { Kind } from "../testing/replay-token-cache.ts";
import {
  authorityRow,
  classify,
  digestOf,
  tick,
  plain,
  post,
  sessionsIn,
  setup,
  snapshot,
  token,
} from "../testing/replay-token-cache.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import type { Answer } from "../testing/scripted-pg.ts";
import { tokenDigest } from "./project-tokens.ts";
import { TOKEN_CACHE_LIMITS, makeTokenCache } from "./token-authority.ts";

const scripted = (answers: [number, string[]][]) => {
  const kinds: Kind[] = [];
  const query: Answer = (sql, params) => {
    const kind = classify(sql);
    kinds.push(kind);
    const asked = sessionsIn(sql, params);
    const [ms, erased] =
      kind === "analytics" ? [0, []] : (answers.shift() ?? [0, []]);
    return Effect.sleep(ms).pipe(
      Effect.andThen(tokenDigest(token)),
      Effect.map((digest) =>
        kind === "erasures"
          ? erased
              .filter((id) => asked.includes(id))
              .map((sessionId) => ({ sessionId }))
          : [
              {
                ...authorityRow(digest),
                erased: erased.filter((id) => asked.includes(id)),
              },
            ],
      ),
      Effect.provide(WebCryptoLayer),
    );
  };
  return { pg: scriptedPg(query), kinds };
};

layer(testApp)("erasure, denial and opt-in semantics", (it) => {
  it.effect(
    "an erased session gets only a cleanup hint, from the cache too",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        fx.db.erased.add("s-gone");
        for (let index = 0; index < 2; index++) {
          expect((yield* post("/s/", snapshot("s-gone"), fx.sink)).status).toBe(
            200,
          );
        }
        expect(fx.queries).toEqual(["recording"]);
        expect(fx.bucket.objects.size).toBe(0);
        const rows = fx.pages.flat();
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.distinct_id === "$cleanup")).toBe(true);
      }),
  );

  it.effect(
    "an erasure is never replaced by a later 'not erased' answer while it is fresh",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        expect((yield* post("/e/", plain(), fx.sink)).status).toBe(200);
        yield* tick(10_000);
        fx.db.erased.add("s-once");
        expect((yield* post("/s/", snapshot("s-once"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.queries).toEqual(["analytics", "erasures"]);
        yield* tick(20_000);
        fx.db.erased.clear();
        expect((yield* post("/s/", snapshot("s-once"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.queries).toEqual(["analytics", "erasures", "recording"]);
        expect(fx.bucket.objects.size).toBe(0);
        expect(
          fx.pages
            .flat()
            .filter((row) => row.kind === "recording")
            .every((row) => row.distinct_id === "$cleanup"),
        ).toBe(true);
        yield* tick(10_000);
        expect((yield* post("/s/", snapshot("s-once"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(1);
      }),
  );

  it.effect(
    "an erasure made after the answer was cached is seen after at most 30 s (bounded staleness window)",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        expect((yield* post("/s/", snapshot("s-window"), fx.sink)).status).toBe(
          200,
        );
        fx.db.erased.add("s-window");
        yield* tick(29_999);
        expect((yield* post("/s/", snapshot("s-window"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(2);
        yield* tick(1);
        expect((yield* post("/s/", snapshot("s-window"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(2);
        expect(fx.pages.flat().at(-1)?.distinct_id).toBe("$cleanup");
      }),
  );

  it.effect(
    "an erasure answer past its 30 s is not reused by a request whose clock trails another request's",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        expect((yield* post("/s/", snapshot("s-lag"), fx.sink)).status).toBe(
          200,
        );
        fx.db.erased.add("s-lag");
        yield* tick(30_000);
        expect((yield* post("/e/", plain(), fx.sink)).status).toBe(200);
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 34);
        expect((yield* post("/s/", snapshot("s-lag"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(1);
        expect(fx.pages.flat().at(-1)?.distinct_id).toBe("$cleanup");
      }),
  );

  it.effect(
    "an unknown token is denied from the cache for 5 s, then looked up again",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        fx.db.exists = false;
        for (let index = 0; index < 2; index++) {
          expect(yield* post("/s/", snapshot("s-deny"), fx.sink)).toMatchObject(
            {
              status: 200,
              project: null,
            },
          );
        }
        expect(fx.queries).toEqual(["recording"]);
        expect(fx.bucket.objects.size).toBe(0);
        expect(fx.pages).toHaveLength(0);
        yield* tick(4999);
        expect((yield* post("/s/", snapshot("s-deny"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.queries).toEqual(["recording"]);
        yield* tick(1);
        fx.db.exists = true;
        expect(yield* post("/s/", snapshot("s-deny"), fx.sink)).toMatchObject({
          status: 200,
          project: "11",
        });
        expect(fx.queries).toEqual(["recording", "recording"]);
        expect(fx.bucket.objects.size).toBe(1);
      }),
  );

  it.effect(
    "recording opt-in comes from the cached settings with the same 30 s expiry",
    () =>
      Effect.gen(function* test() {
        const fx = setup();
        fx.db.optIn = false;
        expect((yield* post("/s/", snapshot("s-opt"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(0);
        fx.db.optIn = true;
        yield* tick(29_999);
        expect((yield* post("/s/", snapshot("s-opt"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(0);
        yield* tick(1);
        expect((yield* post("/s/", snapshot("s-opt"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(1);
        fx.db.optIn = "true";
        yield* tick(30_000);
        expect((yield* post("/s/", snapshot("s-opt"), fx.sink)).status).toBe(
          200,
        );
        expect(fx.bucket.objects.size).toBe(1);
      }),
  );

  it.effect("clear() drops cached erasure answers with the rows", () =>
    Effect.gen(function* test() {
      const fx = setup();
      expect((yield* post("/s/", snapshot("s-clear"), fx.sink)).status).toBe(
        200,
      );
      yield* fx.authority.clear;
      fx.db.erased.add("s-clear");
      expect((yield* post("/s/", snapshot("s-clear"), fx.sink)).status).toBe(
        200,
      );
      expect(fx.queries).toEqual(["recording", "recording"]);
      expect(fx.pages.flat().at(-1)?.distinct_id).toBe("$cleanup");
    }),
  );

  it.effect(
    "an erasure answer naming a session that was not asked about fails closed",
    () =>
      quietly(
        Effect.gen(function* test() {
          const fx = setup();
          expect((yield* post("/e/", plain(), fx.sink)).status).toBe(200);
          fx.db.rogue = "s-unasked";
          expect(yield* post("/s/", snapshot("s-ask"), fx.sink)).toMatchObject({
            status: 503,
            project: null,
          });
          expect(fx.bucket.objects.size).toBe(0);
          yield* fx.authority.clear;
          expect(yield* post("/s/", snapshot("s-ask"), fx.sink)).toMatchObject({
            status: 503,
            project: null,
          });
          expect(fx.queries).toEqual(["analytics", "erasures", "recording"]);
        }),
      ),
  );
});

layer(testApp)(
  "erasure answers under concurrency and at the cache cap",
  (it) => {
    it.effect(
      "a slow 'not erased' erasure-only answer does not override a peer's fresher 'erased'",
      () =>
        Effect.gen(function* test() {
          const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
          const digest = yield* digestOf;
          const { pg } = scripted([
            [200, []],
            [0, ["s-race"]],
          ]);
          yield* authority.read(pg, digest);
          const slow = yield* Effect.forkChild(
            authority.readRecording(pg, digest, ["s-race"]),
          );
          yield* whenSleeping(2);
          yield* TestClock.adjust(20);
          const fast = yield* authority.readRecording(pg, digest, ["s-race"]);
          expect([...fast.erased]).toEqual(["s-race"]);
          yield* TestClock.adjust(180);
          expect([...(yield* Fiber.join(slow)).erased]).toEqual(["s-race"]);
          const again = yield* authority.readRecording(pg, digest, ["s-race"]);
          expect([...again.erased]).toEqual(["s-race"]);
        }),
    );

    it.effect(
      "at 4,096 entries a refresh batch [new, erased] keeps the erased answer (no self-eviction)",
      () =>
        Effect.gen(function* test() {
          const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
          const digest = yield* digestOf;
          const filler = Array.from(
            { length: 4095 },
            (_unused, index) => `f-${index}`,
          );
          const { pg, kinds } = scripted([
            [0, ["s-x"]],
            [0, []],
            [0, []],
          ]);
          yield* authority.read(pg, digest);
          yield* tick(10_000);
          expect([
            ...(yield* authority.readRecording(pg, digest, ["s-x"])).erased,
          ]).toEqual(["s-x"]);
          yield* authority.readRecording(pg, digest, filler);
          yield* tick(20_000);
          const refreshed = yield* authority.readRecording(pg, digest, [
            "s-new",
            "s-x",
          ]);
          expect(kinds).toEqual([
            "analytics",
            "erasures",
            "erasures",
            "recording",
          ]);
          expect([...refreshed.erased]).toEqual(["s-x"]);
          const cached = yield* authority.readRecording(pg, digest, ["s-x"]);
          expect(kinds).toHaveLength(4);
          expect([...cached.erased]).toEqual(["s-x"]);
        }),
    );
  },
);
