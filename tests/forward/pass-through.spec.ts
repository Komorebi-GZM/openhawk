import { gunzipSync } from "node:zlib";

import { Effect, Layer, Option } from "effect";
import { expect, test } from "effect-playwright/test";
import { PostHog } from "posthog-node";

import { E2EProject, OPENHAWK_URL, e2eProject, lakeRows } from "../openhawk.ts";
import { FakePostHog, answered, fakePostHog } from "./fake-posthog.ts";
import {
  SDK_HEADERS,
  directToApp,
  encoded,
  event,
  forwarded,
  onlyRequest,
  relay,
  send,
  sendTo,
  storedOnce,
  uuid,
} from "./sdk.ts";

test.describe(() => {
  test.layer(Layer.merge(e2eProject("forward"), fakePostHog))((it) => {
    it.describe("other SDK requests with FORWARD_TO set", () => {
      it.effect(
        "passes flags, remote config and paths OpenHawk does not serve through to PostHog",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            const cases = [
              [
                "POST",
                "/flags/?v=2&config=true",
                JSON.stringify({ token: project.token, distinct_id: "u1" }),
              ],
              [
                "POST",
                "/decide/?v=4",
                JSON.stringify({ token: project.token }),
              ],
              ["GET", `/array/${project.token}/config.js`, ""],
              ["GET", `/api/surveys/?token=${project.token}`, ""],
              ["GET", `/api/early_access_features/?token=${project.token}`, ""],
              ["GET", `/api/web_experiments/?token=${project.token}`, ""],
              ["GET", `/api/product_tours/?token=${project.token}`, ""],
              [
                "GET",
                `/flags/definitions?token=${project.token}&send_cohorts&v=2`,
                "",
              ],
              [
                "GET",
                `/api/feature_flag/local_evaluation/?token=${project.token}&send_cohorts`,
                "",
              ],
              ["POST", "/i/v1/logs", '{"resourceLogs":[]}'],
              ["POST", "/i/v0/ai", "{}"],
              ["POST", "/i/v0/ai/otel", '{"resourceSpans":[]}'],
              ["POST", "/i/v0/other/", "{}"],
              ["POST", "/i/v1/metrics", '{"resourceMetrics":[]}'],
              [
                "POST",
                "/api/conversations/v1/widget/message",
                JSON.stringify({ token: project.token, message: "hi" }),
              ],
              [
                "GET",
                `/api/projects/@current/feature_flags/beta/remote_config?token=${project.token}`,
                "",
              ],
            ] as const;
            for (const [method, path, body] of cases) {
              const reply = `{"from":"posthog","path":${JSON.stringify(path)}}`;
              yield* fake.answer(
                answered(200, reply, "application/json", {
                  "x-from": "posthog",
                }),
              );
              const answer = yield* send(
                method,
                path,
                { "content-type": "application/json" },
                method === "GET" ? undefined : encoded(body),
              );
              expect({ path, ...answer }).toMatchObject({
                path,
                status: 200,
                body: reply,
                headers: { "x-from": "posthog" },
              });
              const received = yield* onlyRequest;
              expect({
                method: received.method,
                url: received.url,
                body: new TextDecoder().decode(received.body),
              }).toEqual({ method, url: path, body });
            }
          }),
      );

      it.effect(
        "sends posthog-node's secret project key to PostHog when it asks for a remote config payload",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"discount":10}', "application/json", {}),
            );
            const posthog = new PostHog(project.token, {
              host: OPENHAWK_URL,
              secretKey: "phs_for_posthog",
              enableLocalEvaluation: false,
            });
            const payload = yield* Effect.promise(() =>
              posthog.getRemoteConfigPayload("checkout"),
            );
            yield* Effect.promise(() => posthog.shutdown());
            expect(payload).toEqual({ discount: 10 });
            const asked = (yield* fake.received).filter(({ url }) =>
              url.startsWith("/api/projects/"),
            );
            expect(
              asked.map(({ url, headers }) => [url, headers["authorization"]]),
            ).toEqual([
              [
                `/api/projects/@current/feature_flags/checkout/remote_config?token=${project.token}`,
                "Bearer phs_for_posthog",
              ],
            ]);
          }),
      );

      it.effect(
        "keeps a visitor's cookies and sign-in from PostHog, and PostHog's cookies from the visitor",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            const app = yield* directToApp;
            const distinctId = `private-${yield* uuid}`;
            for (const path of ["/e/", "/flags/?v=2"]) {
              yield* fake.answer(
                answered(200, '{"status":1}', "application/json", {
                  "set-cookie": "from_posthog=1; Path=/",
                }),
              );
              const answer = yield* sendTo(
                `http://127.0.0.1:${String(app.port)}`,
                "POST",
                path,
                {
                  ...SDK_HEADERS,
                  "x-everyapp-identity": app.identity,
                  cookie: "session=member",
                  "cf-access-jwt-assertion": "signed.access.jwt",
                  authorization: "Bearer member-token",
                },
                encoded(event(project.token, distinctId)),
              );
              expect(answer).toMatchObject({
                status: 200,
                body: '{"status":1}',
              });
              expect(answer.headers).not.toHaveProperty("set-cookie");
              const received = yield* onlyRequest;
              expect(received.url).toBe(path);
              expect(forwarded(received, SDK_HEADERS)).toEqual(SDK_HEADERS);
              for (const name of [
                "x-everyapp-identity",
                "cookie",
                "cf-access-jwt-assertion",
                "authorization",
              ]) {
                expect(received.headers).not.toHaveProperty(name);
              }
            }
          }),
      );

      it.effect(
        "sends posthog-node's compressed AI event to PostHog with the encoding it names and stores it",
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
            const distinctId = `ai-${yield* uuid}`;
            const posthog = new PostHog(project.token, { host: OPENHAWK_URL });
            const errors: unknown[] = [];
            posthog.on("error", (error: unknown) => {
              errors.push(error);
            });
            posthog.captureAi({
              distinctId,
              event: "$ai_generation",
              uuid: eventId,
              properties: { $ai_trace_id: "trace-1" },
            });
            yield* Effect.promise(() => posthog.shutdown());
            expect(errors).toEqual([]);
            const received = yield* onlyRequest;
            expect(received.url).toBe("/i/v1/ai/events");
            expect(received.headers["authorization"]).toBe(
              `Bearer ${project.token}`,
            );
            expect(received.headers["content-encoding"]).toBe("gzip");
            expect(gunzipSync(received.body).toString()).toContain(eventId);
            yield* storedOnce(distinctId, "$ai_generation");
          }),
      );

      it.effect(
        "never sends OpenHawk's own API requests to PostHog, with a key in a header or the body",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            const fromPostHog = '{"from":"posthog"}';
            yield* fake.answer(
              answered(203, fromPostHog, "application/json", {}),
            );
            const key = "phx_not_for_posthog";
            const withKey = JSON.stringify({
              personal_api_key: key,
              query: { kind: "HogQLQuery", query: "select 1" },
            });
            const answers = [
              yield* send(
                "GET",
                `/api/projects/${String(project.id)}/unknown_endpoint/`,
                {
                  authorization: `Bearer ${key}`,
                },
              ),
              yield* send(
                "POST",
                `/api/projects/${String(project.id)}/unknown_endpoint/`,
                { "content-type": "application/json" },
                encoded(withKey),
              ),
              yield* send(
                "POST",
                `/api/projects/${String(project.id)}/query/`,
                { "content-type": "application/json" },
                encoded(withKey),
              ),
              yield* send("GET", "/api/projects/@current/feature_flags/", {
                authorization: `Bearer ${key}`,
              }),
            ];
            expect(
              answers.filter(
                (answer) =>
                  answer.status === 203 || answer.body === fromPostHog,
              ),
            ).toEqual([]);
            expect(yield* fake.received).toEqual([]);
          }),
      );

      it.effect("keeps OpenHawk's own API with OpenHawk", () =>
        Effect.gen(function* () {
          const fake = yield* FakePostHog;
          yield* fake.answer(
            answered(200, '{"status":1}', "application/json", {}),
          );
          expect(yield* lakeRows("select 1 as one")).toEqual([{ one: 1 }]);
          expect(yield* fake.received).toEqual([]);
        }),
      );

      it.effect(
        "forwards captures, flags and other PostHog paths at once while Postgres does not answer",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {}),
            );
            yield* relay("stall");
            const query = yield* lakeRows("select 1 as one").pipe(
              Effect.timeoutOption("8 seconds"),
              Effect.option,
            );
            expect(Option.flatten(query)).toEqual(Option.none());
            const started = Date.now();
            const answers = [
              yield* send(
                "POST",
                "/e/",
                SDK_HEADERS,
                encoded(event(project.token, `outage-${yield* uuid}`)),
              ),
              yield* send(
                "POST",
                "/flags/?v=2",
                { "content-type": "application/json" },
                encoded({ token: project.token, distinct_id: "u" }),
              ),
              yield* send("GET", `/api/surveys/?token=${project.token}`, {}),
            ];
            expect(answers.map((answer) => answer.status)).toEqual([
              200, 200, 200,
            ]);
            expect(Date.now() - started).toBeLessThan(5000);
            expect(
              (yield* fake.received).map((received) => received.url),
            ).toEqual([
              "/e/",
              "/flags/?v=2",
              `/api/surveys/?token=${project.token}`,
            ]);
          }).pipe(Effect.ensuring(Effect.orDie(relay("resume")))),
      );
    });
  });
  test.layer(e2eProject("forward-down"))((it) => {
    it.describe("a capture while PostHog is down", () => {
      it.effect("answers 502 and still stores the event", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const distinctId = `down-${yield* uuid}`;
          const answer = yield* send(
            "POST",
            "/e/",
            SDK_HEADERS,
            encoded(event(project.token, distinctId)),
          );
          expect(answer.status).toBe(502);
          yield* storedOnce(distinctId, "$pageview");
        }),
      );
    });
  });
});
