import { afterEach, beforeAll, expect, layer, vi } from "@effect/vitest";
import type { Fiber, Supervisor } from "effect";
import { Effect, Function, Layer, Schedule } from "effect";

import {
  adminLayer,
  KEYS,
  SEED_TIMEOUT_MS,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { Unreachable, upstream } from "../testing/upstream.ts";

const TOKEN = "phc_one";
const NOW = "2026-12-07T12:00:00.000Z";
const isPosthog = (host: string) => /(?:^|\.)posthog\.(?:com|dev)$/u.test(host);

const TEE = {
  "content-type": "application/json",
  "user-agent": "posthog-node/6.8.3",
  host: "us.i.posthog.com",
  "x-forwarded-host": "us.i.posthog.com",
  "x-forwarded-proto": "https",
  "x-forwarded-for": "203.0.113.7",
  forwarded: "for=203.0.113.7;host=eu.i.posthog.com;proto=https",
  referer: "https://us.posthog.com/project/1",
  origin: "https://app.posthog.com",
};

const injected: string[] = [];
const global: string[] = [];
const hostOf = (input: RequestInfo | URL) =>
  new URL(input instanceof Request ? input.url : String(input)).hostname;
const recordingUpstream = upstream((url) => {
  injected.push(hostOf(url));
  return Effect.fail(new Unreachable({ reason: "no upstream in this test" }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

beforeAll(
  () =>
    Effect.gen(function* seed() {
      resetSentRows();
      yield* seedTwoProjects;
    }).pipe(Effect.provide(adminLayer)),
  SEED_TIMEOUT_MS,
);

const capture = (distinctId: string) => ({
  api_key: TOKEN,
  event: "$pageview",
  distinct_id: distinctId,
  timestamp: NOW,
  properties: { $current_url: "https://shop.test/" },
});

const REQUESTS: readonly (readonly [string, Sent, number | null])[] = [
  ["/e/", { method: "POST", body: JSON.stringify(capture("tee-e")) }, 200],
  [
    "/i/v0/e/",
    { method: "POST", body: JSON.stringify(capture("tee-v0")) },
    200,
  ],
  [
    "/batch/",
    {
      method: "POST",
      body: JSON.stringify({ api_key: TOKEN, batch: [capture("tee-batch")] }),
    },
    200,
  ],
  [
    "/capture/",
    { method: "POST", body: JSON.stringify(capture("tee-c")) },
    200,
  ],
  ["/track/", { method: "POST", body: JSON.stringify(capture("tee-t")) }, 200],
  [
    "/engage/",
    {
      method: "POST",
      body: JSON.stringify({
        ...capture("tee-engage"),
        event: "$identify",
        properties: { $set: { plan: "pro" } },
      }),
    },
    200,
  ],
  [
    "/s/",
    {
      method: "POST",
      body: JSON.stringify({
        api_key: TOKEN,
        event: "$snapshot",
        distinct_id: "tee-replay",
        timestamp: NOW,
        properties: {
          $session_id: "tee-session",
          $window_id: "tee-window",
          $snapshot_data: [{ type: 3, data: { source: 1 }, timestamp: 1 }],
        },
      }),
    },
    200,
  ],
  [
    "/i/v1/analytics/events",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "posthog-sdk-info": "posthog-node/6.8.3",
        "posthog-attempt": "1",
        "posthog-request-id": "0193f6d2-7c1e-7000-8000-0000000000fe",
        "posthog-request-timestamp": NOW,
      },
      body: JSON.stringify({
        created_at: NOW,
        batch: [
          {
            event: "signed_up",
            uuid: "0193f6d2-7c1e-7000-8000-0000000000ff",
            distinct_id: "tee-v1",
            timestamp: NOW,
            options: {},
            properties: {},
          },
        ],
      }),
    },
    200,
  ],
  [
    "/flags/?v=2",
    {
      method: "POST",
      body: JSON.stringify({ token: TOKEN, distinct_id: "tee-flags" }),
    },
    200,
  ],
  [
    "/decide/?v=3",
    {
      method: "POST",
      body: JSON.stringify({ token: TOKEN, distinct_id: "tee-decide" }),
    },
    200,
  ],
  [`/array/${TOKEN}/config`, {}, 200],
  [`/array/${TOKEN}/config.js`, {}, 200],
  ["/static/array.js", {}, 404],
  ["/static/1.300.0/recorder.js", {}, 404],
  [
    "/api/projects/1/events/",
    { headers: { authorization: `Bearer ${KEYS[1]}` } },
    200,
  ],
  [
    "/api/projects/1/query/",
    {
      method: "POST",
      headers: { authorization: `Bearer ${KEYS[1]}` },
      body: JSON.stringify({
        query: { kind: "HogQLQuery", query: "select count() from events" },
      }),
    },
    200,
  ],
];

layer(Layer.merge(adminLayer, app.testApp), {
  excludeTestServices: true,
})("OpenHawk and PostHog's servers", (it) => {
  it.effect(
    "answers every SDK and API path without calling PostHog, even with the tee's headers",
    () =>
      Effect.gen(function* test() {
        injected.length = 0;
        global.length = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
          global.push(hostOf(input));
          return Promise.reject(new Error("no direct fetch in this test"));
        });
        const live = new Set<Fiber.Fiber<unknown, unknown>>();
        const tracking: Supervisor.Supervisor = {
          onStart: (fiber) => {
            live.add(fiber);
          },
          onEnd: (fiber) => {
            live.delete(fiber);
          },
          onBlock: Function.constVoid,
          onUnblock: Function.constVoid,
        };
        yield* Effect.withSupervisor(
          Effect.gen(function* answerEveryPath() {
            for (const [path, sent, status] of REQUESTS) {
              const answer = yield* withIssueArchive(
                app.call(
                  path,
                  { ...sent, headers: { ...TEE, ...sent.headers } },
                  { database: adminLayer, upstream: recordingUpstream.client },
                ),
              );
              if (status !== null) {
                expect(answer.status, `${path} ${answer.text}`).toBe(status);
              }
            }
          }),
          tracking,
        );
        yield* Effect.repeat(
          Effect.sync(() => live.size),
          {
            schedule: Schedule.spaced("5 millis"),
            until: (running) => running === 0,
          },
        );
        expect(
          [...injected, ...global].filter((host) => isPosthog(host)),
        ).toEqual([]);
        expect(global).toEqual([]);
        expect(injected).toEqual([]);
      }),
  );
});
