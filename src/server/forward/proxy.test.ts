import { describe, expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber, Logger, Option, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import {
  COPY_AFTER_PRIMARY,
  COPY_LAG_LIMIT_BYTES,
  COPY_WAITS_FOR_PRIMARY,
  forwardOrServe,
} from "./proxy.ts";
import type { OpenHawk } from "./proxy.ts";

const WAIT_UNTIL_BUDGET_MS = 30_000;

interface Seen {
  readonly body: string;
  readonly aborted: boolean;
}

const harness = Effect.gen(function* () {
  const answer = yield* Deferred.make<void>();
  const seen = yield* Ref.make<readonly Seen[]>([]);
  const finished = yield* Deferred.make<void>();
  const background: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => {
    background.push(promise);
  };
  const client = HttpClient.make((request) =>
    Effect.promise(() =>
      "body" in request.body && request.body.body instanceof ReadableStream
        ? new Response(request.body.body).arrayBuffer()
        : Promise.resolve(new ArrayBuffer(0)),
    ).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.as(
        HttpClientResponse.fromWeb(request, new Response("from upstream")),
      ),
    ),
  );
  const openhawk =
    (hold: boolean): OpenHawk =>
    (request) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const body = yield* Effect.promise(() => request.text());
          if (hold) {
            yield* Effect.promise(
              () =>
                new Promise((resolve) => {
                  request.signal.addEventListener("abort", resolve);
                }),
            );
          }
          yield* Ref.update(seen, (all) => [
            ...all,
            {
              body,
              aborted: request.signal.aborted,
            },
          ]);
          yield* Deferred.complete(finished, Effect.void);
          return new Response(null, { status: 200 });
        }),
      );
  const capture = new Request("https://openhawk.test/e/", {
    method: "POST",
    body: '{"event":"$pageview"}',
  });
  const backgroundDone = Effect.promise(() => Promise.all(background));
  const settled = backgroundDone.pipe(Effect.andThen(Deferred.await(finished)));
  return {
    answer,
    seen,
    waitUntil,
    client,
    openhawk,
    capture,
    backgroundDone,
    settled,
  };
});

describe("forwardOrServe", () => {
  it.live("starts OpenHawk's capture only after the upstream answers", () =>
    Effect.gen(function* test() {
      const h = yield* harness;
      const forwarded = yield* forwardOrServe(
        h.capture,
        { FORWARD_TO: "https://us.i.example.com" },
        { waitUntil: h.waitUntil },
        h.openhawk(false),
        {
          lagBytes: 1024,
          waitForPrimary: "1 second",
          afterPrimary: "1 second",
        },
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, h.client),
        Effect.forkChild,
      );
      yield* Effect.sleep("50 millis");
      expect(yield* Ref.get(h.seen)).toEqual([]);
      yield* Deferred.complete(h.answer, Effect.void);
      const response = yield* Fiber.join(forwarded);
      expect(yield* Effect.promise(() => response.text())).toBe(
        "from upstream",
      );
      yield* h.settled;
      expect(yield* Ref.get(h.seen)).toEqual([
        { body: '{"event":"$pageview"}', aborted: false },
      ]);
    }),
  );

  it.live(
    "captures an event in an address, and keeps caches from answering the next one",
    () =>
      Effect.gen(function* test() {
        const h = yield* harness;
        yield* Deferred.complete(h.answer, Effect.void);
        const answers = yield* Effect.forEach(
          [new Request("https://openhawk.test/e/?data=x"), h.capture],
          (request) =>
            forwardOrServe(
              request,
              { FORWARD_TO: "https://us.i.example.com" },
              { waitUntil: h.waitUntil },
              h.openhawk(false),
              {
                lagBytes: 1024,
                waitForPrimary: "1 second",
                afterPrimary: "1 second",
              },
            ).pipe(Effect.provideService(HttpClient.HttpClient, h.client)),
        );
        expect(
          answers.map((answer) => answer.headers.get("cache-control")),
        ).toEqual(["no-store", null]);
        expect(
          yield* Effect.promise(
            () => answers[0]?.text() ?? Promise.resolve(""),
          ),
        ).toBe("from upstream");
        yield* h.backgroundDone;
        expect((yield* Ref.get(h.seen)).map(({ body }) => body)).toEqual([
          "",
          '{"event":"$pageview"}',
        ]);
      }),
  );

  it.live("cancels OpenHawk's capture when the deadline passes", () =>
    Effect.gen(function* test() {
      const h = yield* harness;
      yield* Deferred.complete(h.answer, Effect.void);
      yield* forwardOrServe(
        h.capture,
        { FORWARD_TO: "https://us.i.example.com" },
        { waitUntil: h.waitUntil },
        h.openhawk(true),
        {
          lagBytes: 1024,
          waitForPrimary: "1 second",
          afterPrimary: "20 millis",
        },
      ).pipe(Effect.provideService(HttpClient.HttpClient, h.client));
      yield* h.settled;
      expect(yield* Ref.get(h.seen)).toEqual([
        { body: '{"event":"$pageview"}', aborted: true },
      ]);
    }),
  );

  it.live(
    "ends OpenHawk's copy at the real deadline, inside the 30 s waitUntil budget",
    () =>
      Effect.gen(function* test() {
        const h = yield* harness;
        yield* Deferred.complete(h.answer, Effect.void);
        yield* forwardOrServe(
          h.capture,
          { FORWARD_TO: "https://us.i.example.com" },
          { waitUntil: h.waitUntil },
          h.openhawk(true),
          {
            lagBytes: COPY_LAG_LIMIT_BYTES,
            waitForPrimary: COPY_WAITS_FOR_PRIMARY,
            afterPrimary: COPY_AFTER_PRIMARY,
          },
        ).pipe(Effect.provideService(HttpClient.HttpClient, h.client));
        const answeredAt = Date.now();
        const done = yield* Effect.forkChild(h.backgroundDone);
        yield* Effect.sleep("25 seconds");
        expect(done.pollUnsafe()).toBeUndefined();
        yield* Fiber.join(done);
        expect(Date.now() - answeredAt).toBeLessThan(WAIT_UNTIL_BUDGET_MS);
      }),
    40_000,
  );

  it.live(
    "captures OpenHawk's copy without the upstream's answer when it takes too long",
    () =>
      Effect.gen(function* test() {
        const h = yield* harness;
        const forwarded = yield* forwardOrServe(
          h.capture,
          { FORWARD_TO: "https://us.i.example.com" },
          { waitUntil: h.waitUntil },
          h.openhawk(false),
          {
            lagBytes: 1024,
            waitForPrimary: "50 millis",
            afterPrimary: "2 seconds",
          },
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, h.client),
          Effect.forkChild,
        );
        yield* Effect.sleep("20 millis");
        yield* h.settled;
        expect(yield* Ref.get(h.seen)).toEqual([
          { body: '{"event":"$pageview"}', aborted: false },
        ]);
        expect(forwarded.pollUnsafe()).toBeUndefined();
        yield* Deferred.complete(h.answer, Effect.void);
        expect((yield* Fiber.join(forwarded)).status).toBe(200);
      }),
  );

  it.effect(
    "leaves a capture of 20 seconds enough time when the upstream never answers",
    () =>
      Effect.gen(function* test() {
        const h = yield* harness;
        const clock = yield* Clock.Clock;
        const stored = yield* Ref.make<readonly boolean[]>([]);
        yield* forwardOrServe(
          h.capture,
          { FORWARD_TO: "https://us.i.example.com" },
          { waitUntil: h.waitUntil },
          (request) =>
            Effect.runPromise(
              Effect.promise(() => request.text()).pipe(
                Effect.andThen(Effect.sleep("20 seconds")),
                Effect.andThen(
                  Ref.update(stored, (all) => [
                    ...all,
                    !request.signal.aborted,
                  ]),
                ),
                Effect.as(new Response(null, { status: 200 })),
                Effect.provideService(Clock.Clock, clock),
              ),
            ),
          {
            lagBytes: COPY_LAG_LIMIT_BYTES,
            waitForPrimary: COPY_WAITS_FOR_PRIMARY,
            afterPrimary: COPY_AFTER_PRIMARY,
          },
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, h.client),
          Effect.forkChild,
        );
        const second = TestClock.withLive(Effect.sleep("5 millis")).pipe(
          Effect.andThen(TestClock.adjust("1 second")),
        );
        yield* Effect.repeat(second, { times: 30 });
        yield* h.backgroundDone;
        expect(yield* Ref.get(stored)).toEqual([true]);
      }),
  );

  it.live("logs which capture OpenHawk refused, without its query", () =>
    Effect.gen(function* test() {
      const h = yield* harness;
      yield* Deferred.complete(h.answer, Effect.void);
      const lines: string[] = [];
      yield* forwardOrServe(
        new Request("https://openhawk.test/e/?token=secret", {
          method: "POST",
          body: "{}",
        }),
        { FORWARD_TO: "https://us.i.example.com" },
        { waitUntil: h.waitUntil },
        () => Promise.resolve(new Response(null, { status: 400 })),
        {
          lagBytes: 1024,
          waitForPrimary: "1 second",
          afterPrimary: "1 second",
        },
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, h.client),
        Effect.provide(
          Logger.layer([
            Logger.map(Logger.formatJson, (line) => {
              lines.push(line);
            }),
          ]),
        ),
      );
      yield* h.backgroundDone;
      expect(lines.map((line): unknown => JSON.parse(line))).toMatchObject([
        {
          message: "forwarded capture not stored",
          annotations: { path: "/e/", status: 400 },
        },
      ]);
      expect(lines.join("")).not.toContain("secret");
    }),
  );

  it.live(
    "ends OpenHawk's copy on time when the upstream never answers after the body arrived",
    () =>
      Effect.gen(function* test() {
        const h = yield* harness;
        const forwarded = yield* forwardOrServe(
          h.capture,
          { FORWARD_TO: "https://us.i.example.com" },
          { waitUntil: h.waitUntil },
          h.openhawk(false),
          {
            lagBytes: 1024,
            waitForPrimary: "1 second",
            afterPrimary: "100 millis",
          },
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, h.client),
          Effect.forkChild,
        );
        yield* Effect.sleep("50 millis");
        const ended = yield* h.backgroundDone.pipe(
          Effect.timeoutOption("2 seconds"),
        );
        expect(Option.isSome(ended)).toBe(true);
        expect(yield* Ref.get(h.seen)).toEqual([]);
        yield* Deferred.complete(h.answer, Effect.void);
        yield* Fiber.join(forwarded);
      }),
  );

  it.live("passes a path of very many slashes on in time", () =>
    Effect.gen(function* test() {
      const h = yield* harness;
      yield* Deferred.complete(h.answer, Effect.void);
      const response = yield* forwardOrServe(
        new Request(`https://openhawk.test/e${"/".repeat(500_000)}x`, {
          method: "POST",
          body: "{}",
        }),
        { FORWARD_TO: "https://us.i.example.com" },
        { waitUntil: h.waitUntil },
        h.openhawk(false),
        {
          lagBytes: 1024,
          waitForPrimary: "1 second",
          afterPrimary: "1 second",
        },
      ).pipe(Effect.provideService(HttpClient.HttpClient, h.client));
      expect(yield* Effect.promise(() => response.text())).toBe(
        "from upstream",
      );
    }),
  );

  it.effect("does not show the refused setting in its answer", () =>
    Effect.gen(function* test() {
      const h = yield* harness;
      const response = yield* forwardOrServe(
        h.capture,
        { FORWARD_TO: "https://user:secret@us.i.example.com" },
        { waitUntil: h.waitUntil },
        h.openhawk(false),
        {
          lagBytes: 1024,
          waitForPrimary: "1 second",
          afterPrimary: "1 second",
        },
      ).pipe(Effect.provideService(HttpClient.HttpClient, h.client));
      const body = yield* Effect.promise(() => response.text());
      expect({
        status: response.status,
        secret: body.includes("secret"),
      }).toEqual({ status: 500, secret: false });
    }),
  );
});
