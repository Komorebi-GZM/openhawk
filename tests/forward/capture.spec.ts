import { gunzipSync } from "node:zlib";

import { Deferred, Effect, Fiber, Layer } from "effect";
import { expect, test } from "effect-playwright/test";
import { PostHog } from "posthog-node";

import { portableSql } from "../database.ts";
import {
  E2EProject,
  OPENHAWK_URL,
  e2eProject,
  poll,
  rawRows,
} from "../openhawk.ts";
import { FakePostHog, answered, fakePostHog } from "./fake-posthog.ts";
import {
  SDK_HEADERS,
  countryOf,
  encoded,
  event,
  forwarded,
  gzip,
  onlyRequest,
  send,
  stored,
  storedOnce,
  storedTimes,
  uuid,
} from "./sdk.ts";

test.describe(() => {
  test.layer(Layer.merge(e2eProject("forward"), fakePostHog))((it) => {
    it.describe("a capture with FORWARD_TO set", () => {
      it.effect(
        "sends a gzip capture to PostHog byte for byte, answers with PostHog's response and stores the event",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {
                "x-from": "posthog",
              }),
            );
            const distinctId = `gzip-${yield* uuid}`;
            const body = yield* gzip(
              JSON.stringify([event(project.token, distinctId)]),
            );
            const path = `/e/?ip=0&_=1766059200000&ver=1.457.14&compression=gzip-js`;
            const answer = yield* send("POST", path, SDK_HEADERS, body);
            expect(answer).toMatchObject({
              status: 200,
              body: '{"status":1}',
              headers: { "x-from": "posthog" },
            });
            const received = yield* onlyRequest;
            expect(received.method).toBe("POST");
            expect(received.url).toBe(path);
            expect(received.body).toEqual(body);
            expect(forwarded(received, SDK_HEADERS)).toEqual(SDK_HEADERS);
            yield* storedOnce(distinctId, "$pageview");
          }),
      );

      it.effect(
        "sends a base64 form body to PostHog unchanged and stores the event",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {}),
            );
            const distinctId = `base64-${yield* uuid}`;
            const data = btoa(
              JSON.stringify(event(project.token, distinctId, "signed up")),
            );
            const body = encoded(`data=${encodeURIComponent(data)}`);
            const headers = {
              ...SDK_HEADERS,
              "content-type": "application/x-www-form-urlencoded",
            };
            const answer = yield* send("POST", "/batch/", headers, body);
            expect(answer.status).toBe(200);
            const received = yield* onlyRequest;
            expect(received.url).toBe("/batch/");
            expect(received.body).toEqual(body);
            expect(forwarded(received, headers)).toEqual(headers);
            yield* storedOnce(distinctId, "signed up");
            expect(yield* countryOf(distinctId)).toEqual([
              { country: expect.stringMatching(/^[A-Z]{2}$/u) },
            ]);
          }),
      );

      it.effect(
        "sends posthog-node's batch to PostHog with its token and stores it",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            const eventId = yield* uuid;
            yield* fake.answer(
              answered(
                200,
                JSON.stringify({ results: { [eventId]: { result: "ok" } } }),
                "application/json",
                {},
              ),
            );
            const distinctId = `node-${yield* uuid}`;
            const posthog = new PostHog(project.token, {
              host: OPENHAWK_URL,
              flushAt: 100,
              flushInterval: 0,
            });
            const errors: unknown[] = [];
            posthog.on("error", (error: unknown) => {
              errors.push(error);
            });
            posthog.capture({
              distinctId,
              event: "node signup",
              uuid: eventId,
            });
            yield* Effect.promise(() => posthog.shutdown());
            expect(errors).toEqual([]);
            const received = yield* onlyRequest;
            expect(received.url).toBe("/i/v1/analytics/events");
            expect(received.headers["authorization"]).toBe(
              `Bearer ${project.token}`,
            );
            yield* storedOnce(distinctId, "node signup");
          }),
      );

      it.effect(
        "sends posthog-node's old project token without a prefix on to PostHog",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            const token = `old_${(yield* uuid).slice(1)}`;
            yield* portableSql(
              `update projects set token = '${token}' where id = ${project.id}`,
            );
            const eventId = yield* uuid;
            yield* fake.answer(
              answered(
                200,
                JSON.stringify({ results: { [eventId]: { result: "ok" } } }),
                "application/json",
                {},
              ),
            );
            const distinctId = `old-${yield* uuid}`;
            const posthog = new PostHog(token, {
              host: OPENHAWK_URL,
              flushAt: 100,
              flushInterval: 0,
            });
            posthog.capture({ distinctId, event: "old signup", uuid: eventId });
            yield* Effect.promise(() => posthog.shutdown());
            const received = yield* onlyRequest;
            expect(received.headers["authorization"]).toBe(`Bearer ${token}`);
            yield* storedOnce(distinctId, "old signup");
            const rows = yield* rawRows(project.id);
            expect(rows.filter((row) => row.uuid === eventId)).toHaveLength(1);
          }).pipe(
            Effect.ensuring(
              Effect.flatMap(E2EProject, ({ id, token }) =>
                Effect.orDie(
                  portableSql(
                    `update projects set token = '${token}' where id = ${id}`,
                  ),
                ),
              ),
            ),
          ),
      );

      it.effect(
        "gives the SDK PostHog's error and still stores the event",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(503, "upstream busy", "text/plain", {
                "retry-after": "7",
              }),
            );
            const distinctId = `refused-${yield* uuid}`;
            const answer = yield* send(
              "POST",
              "/i/v0/e/",
              SDK_HEADERS,
              encoded(event(project.token, distinctId)),
            );
            expect(answer).toMatchObject({
              status: 503,
              body: "upstream busy",
              headers: { "retry-after": "7" },
            });
            yield* storedOnce(distinctId, "$pageview");
          }),
      );

      it.effect("hides a personal key inside a compressed body", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const fake = yield* FakePostHog;
          yield* fake.answer(
            answered(200, '{"status":1}', "application/json", {}),
          );
          const secret = "k".repeat(43);
          const bodyWith = (key: string) =>
            JSON.stringify({
              ...event(project.token, "ünï"),
              personal_api_key: key,
            });
          const answer = yield* send(
            "POST",
            "/e/",
            SDK_HEADERS,
            yield* gzip(bodyWith(`phx_${secret}`)),
          );
          expect(answer.status).toBe(200);
          const { body } = yield* onlyRequest;
          expect(gunzipSync(body).toString()).toBe(
            bodyWith("x".repeat(4 + secret.length)),
          );
        }),
      );

      it.effect("stores the event once PostHog answers, not before", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const fake = yield* FakePostHog;
          const release = yield* Deferred.make<void>();
          yield* fake.answer({
            ...answered(200, '{"status":1}', "application/json", {}),
            release,
          });
          const distinctId = `slow-${yield* uuid}`;
          const answer = yield* send(
            "POST",
            "/e/",
            SDK_HEADERS,
            encoded(event(project.token, distinctId)),
          ).pipe(Effect.forkChild);
          yield* poll(fake.received, (received) => {
            expect(received).toHaveLength(1);
          });
          yield* Effect.sleep("2 seconds");
          expect(yield* stored(distinctId)).toEqual([]);
          expect(answer.pollUnsafe()).toBeUndefined();
          yield* Deferred.complete(release, Effect.void);
          expect((yield* Fiber.join(answer)).status).toBe(200);
          yield* storedOnce(distinctId, "$pageview");
        }),
      );

      it.effect(
        "stores the event at its own time while PostHog still hasn't answered",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            const release = yield* Deferred.make<void>();
            yield* fake.answer({
              ...answered(200, '{"status":1}', "application/json", {}),
              release,
            });
            const distinctId = `hung-${yield* uuid}`;
            const sentAt = new Date();
            const answer = yield* send(
              "POST",
              "/batch/",
              SDK_HEADERS,
              encoded({
                api_key: project.token,
                sent_at: sentAt.toISOString(),
                batch: [
                  {
                    event: "$pageview",
                    distinct_id: distinctId,
                    timestamp: sentAt.toISOString(),
                    properties: { $lib: "web" },
                  },
                ],
              }),
            ).pipe(Effect.forkChild);
            yield* Effect.sleep("10 seconds");
            yield* storedOnce(distinctId, "$pageview");
            expect(answer.pollUnsafe()).toBeUndefined();
            const [storedAt] = yield* storedTimes(distinctId);
            expect(Math.abs((storedAt ?? 0) - sentAt.getTime())).toBeLessThan(
              3000,
            );
            yield* Deferred.complete(release, Effect.void);
            expect((yield* Fiber.join(answer)).status).toBe(200);
          }),
      );

      it.effect(
        "gives the SDK PostHog's answer when OpenHawk refuses the capture",
        () =>
          Effect.gen(function* () {
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {}),
            );
            for (const body of [
              JSON.stringify(event("phc_unknown_to_openhawk", "nobody")),
              "{not json",
            ]) {
              const answer = yield* send(
                "POST",
                "/e/",
                SDK_HEADERS,
                encoded(body),
              );
              expect(answer).toMatchObject({
                status: 200,
                body: '{"status":1}',
              });
            }
            expect(
              (yield* fake.received).map((received) =>
                new TextDecoder().decode(received.body),
              ),
            ).toEqual([
              JSON.stringify(event("phc_unknown_to_openhawk", "nobody")),
              "{not json",
            ]);
          }),
      );
    });
  });
});
