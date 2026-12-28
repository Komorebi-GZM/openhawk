import { Effect, Layer } from "effect";
import { expect, test } from "effect-playwright/test";

import { E2EProject, e2eProject, poll } from "../openhawk.ts";
import { FakePostHog, answered, fakePostHog } from "./fake-posthog.ts";
import {
  SDK_HEADERS,
  clearWorkerLogs,
  directToApp,
  encoded,
  event,
  onlyRequest,
  send,
  startUpload,
  stored,
  storedOnce,
  uuid,
  workerLogs,
} from "./sdk.ts";

const SIX_MIB = 6 * 1024 * 1024;
const EVENTS = 12;

const batchOf = (token: string, distinctId: string, bytes: number) => {
  const withPad = (last: number) =>
    encoded(
      Array.from({ length: EVENTS }, (_entry, index) => ({
        ...event(token, distinctId, "big"),
        properties: {
          $lib: "web",
          pad: "x".repeat(index === EVENTS - 1 ? last : 500_000),
        },
      })),
    );
  const base = withPad(0).byteLength;
  return withPad(bytes - base);
};

const notStoredLogged = (reason: string) =>
  poll(workerLogs, (logs) => {
    expect(logs).toContain("forwarded capture not stored");
    expect(logs).toContain(reason);
  });

test.describe(() => {
  test.layer(Layer.merge(e2eProject("forward-limits"), fakePostHog))((it) => {
    it.describe("limits on the copy OpenHawk stores", () => {
      it.effect("stores a capture of exactly 6 MiB", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const fake = yield* FakePostHog;
          yield* fake.answer(
            answered(200, '{"status":1}', "application/json", {}),
          );
          const distinctId = `six-mib-${yield* uuid}`;
          const body = batchOf(project.token, distinctId, SIX_MIB);
          expect(body.byteLength).toBe(SIX_MIB);
          const answer = yield* send("POST", "/e/", SDK_HEADERS, body);
          expect(answer.status).toBe(200);
          expect((yield* onlyRequest).body.byteLength).toBe(SIX_MIB);
          yield* poll(stored(distinctId), (rows) => {
            expect(rows).toHaveLength(EVENTS);
          });
        }),
      );

      it.effect(
        "forwards a capture one byte over 6 MiB whole, and drops OpenHawk's copy",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {}),
            );
            yield* clearWorkerLogs;
            const distinctId = `over-six-mib-${yield* uuid}`;
            const body = batchOf(project.token, distinctId, SIX_MIB + 1);
            const answer = yield* send("POST", "/e/", SDK_HEADERS, body);
            expect(answer.status).toBe(200);
            expect((yield* onlyRequest).body).toEqual(body);
            yield* notStoredLogged("CopyFellBehind");
            expect(yield* stored(distinctId)).toEqual([]);
          }),
      );

      it.effect(
        "sends nothing to PostHog and stores nothing when the client goes away mid-body",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {}),
            );
            yield* clearWorkerLogs;
            const distinctId = `gone-${yield* uuid}`;
            const body = encoded(event(project.token, distinctId));
            const app = yield* directToApp;
            yield* Effect.scoped(
              Effect.gen(function* () {
                const upload = yield* startUpload(
                  app,
                  "/e/",
                  body.byteLength + 1,
                );
                yield* upload.write(body);
              }),
            );
            yield* notStoredLogged("RequestBodyFailed");
            const after = encoded(event(project.token, `${distinctId}-after`));
            const answer = yield* send("POST", "/e/", SDK_HEADERS, after);
            expect(answer.status).toBe(200);
            yield* storedOnce(`${distinctId}-after`, "$pageview");
            expect(yield* stored(distinctId)).toEqual([]);
            expect(
              (yield* fake.received).map((received) => received.body),
            ).toEqual([after]);
            expect(yield* fake.arrived).toBe(1);
          }),
      );
    });
  });
});
