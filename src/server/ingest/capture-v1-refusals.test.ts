import { expect, layer } from "@effect/vitest";
import { Effect, Fiber } from "effect";

import * as app from "../testing/app.ts";
import { capturedLogs } from "../testing/logs.ts";
import { throughFailover } from "../testing/token-isolate.ts";
import {
  body,
  capturing,
  event,
  headers,
  post,
  UUID_A,
  UUID_B,
} from "./capture-v1.test-support.ts";
import {
  EventSink,
  PipelineError,
  StorageError,
  unavailableEventSink,
} from "./event-sink.ts";

const UUID_C = "0193f6d2-7c1e-7000-8000-00000000000c";
const UUID_D = "0193f6d2-7c1e-7000-8000-00000000000d";

const refusing = (status: 400 | 413) =>
  EventSink.of({
    write: () =>
      Effect.fail(new StorageError({ cause: new PipelineError({ status }) })),
  });

layer(app.testApp)(
  "capture v1 (/i/v1/analytics/events) drops and refusals",
  (it) => {
    it.effect(
      "cleans NUL and lone surrogates and drops rows the stream would refuse",
      () =>
        Effect.gen(function* test() {
          const { written, sink } = capturing();
          const ids = [1, 2, 3, 4].map(
            (index) => `0193f6d2-7c1e-7000-8000-00000000020${index}`,
          );
          const response = yield* post(
            {
              body: body([
                event({
                  uuid: ids[0],
                  session_id: "s\u0000",
                  properties: {
                    "k\u0000": "a\u0000b",
                    nested: [{ lone: "x\uD800" }],
                  },
                }),
                event({ uuid: ids[1], event: "$recording_info" }),
                event({ uuid: ids[2], event: "bad\u0000name" }),
                event({
                  uuid: ids[3],
                  event: "$groupidentify",
                  properties: {
                    $group_type: "company",
                    $group_key: "acme",
                    $group_set: "not an object",
                  },
                }),
              ]),
            },
            { sink },
          );
          expect(response.status).toBe(200);
          expect(response.body).toEqual({
            results: {
              [ids[0] ?? ""]: { result: "ok" },
              [ids[1] ?? ""]: { result: "ok" },
              [ids[2] ?? ""]: { result: "drop", details: "invalid_event" },
              [ids[3] ?? ""]: { result: "drop", details: "invalid_group_set" },
            },
          });
          expect(written).toHaveLength(2);
          expect(written[0]?.properties).toMatchObject({
            "k\uFFFD": "a\uFFFDb",
            nested: [{ lone: "x\uFFFD" }],
            $session_id: "s\uFFFD",
          });
        }),
    );

    it.effect("drops cookieless events", () =>
      Effect.gen(function* test() {
        const { written, sink } = capturing();
        const response = yield* post(
          {
            body: body([
              event({ uuid: UUID_A, distinct_id: "$posthog_cookieless" }),
              event({ uuid: UUID_B, options: { cookieless_mode: true } }),
            ]),
          },
          { sink },
        );
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          results: {
            [UUID_A]: { result: "drop", details: "cookieless_unsupported" },
            [UUID_B]: { result: "drop", details: "cookieless_unsupported" },
          },
        });
        expect(written).toEqual([]);
      }),
    );

    it.effect.each([
      [
        "no Authorization header",
        headers({ authorization: undefined }),
        401,
        "missing_authorization",
      ],
      [
        "a personal API key",
        headers({ authorization: "Bearer phx_personal" }),
        401,
        "invalid_api_token",
      ],
      [
        "a Basic scheme",
        headers({ authorization: "Basic abc" }),
        400,
        "invalid_header_value",
      ],
      [
        "no PostHog-Request-Id",
        headers({ "posthog-request-id": undefined }),
        400,
        "missing_required_headers",
      ],
      [
        "a form body",
        headers({ "content-type": "application/x-www-form-urlencoded" }),
        415,
        "unsupported_content_type",
      ],
      [
        "a PostHog-Request-Timestamp on a day that doesn't exist",
        headers({ "posthog-request-timestamp": "2026-02-29T01:00:00Z" }),
        400,
        "invalid_header_value",
      ],
      [
        "brotli",
        headers({ "content-encoding": "compress" }),
        415,
        "unsupported_encoding",
      ],
    ] as const)("refuses a request with %s", ([, sent, status, error]) =>
      Effect.gen(function* test() {
        const response = yield* post({ headers: sent, body: body([event()]) });
        expect(response.status).toBe(status);
        expect(response.body).toMatchObject({
          error,
          error_uri: "https://posthog.com/docs/api",
        });
      }),
    );

    it.effect.each([
      ["1", 200],
      ["+2", 200],
      ["4294967295", 200],
      ["4294967296", 400],
      ["0", 400],
      ["1e2", 400],
      ["1.0", 400],
      ["0x2", 400],
    ] as const)("answers PostHog-Attempt %s with %i", ([attempt, status]) =>
      Effect.gen(function* test() {
        const response = yield* post({
          headers: headers({ "posthog-attempt": attempt }),
          body: body([event()]),
        });
        expect(response.status).toBe(status);
      }),
    );

    it.effect("names every missing header in one 400", () =>
      Effect.gen(function* test() {
        const response = yield* post({
          headers: headers({
            "posthog-attempt": undefined,
            "user-agent": undefined,
          }),
          body: body([event()]),
        });
        expect(response.body).toMatchObject({
          error_description:
            'request is missing required headers: ["PostHog-Attempt", "user-agent"]',
        });
      }),
    );

    it.effect.each([
      ["an empty batch", body([]), "empty_batch"],
      ["no uuid", body([event({ uuid: "" })]), "missing_event_uuid"],
      ["a bad uuid", body([event({ uuid: "nope" })]), "invalid_event_uuid"],
      [
        "a uuid without its first hyphen",
        body([event({ uuid: UUID_A.replace("-", "") })]),
        "invalid_event_uuid",
      ],
      ["broken JSON", "{", "request_parsing_error"],
      [
        "text that isn't UTF-8",
        Buffer.from(body([event({ distinct_id: "café" })]), "latin1"),
        "request_parsing_error",
      ],
      [
        "a created_at on a day that doesn't exist",
        JSON.stringify({
          created_at: "2026-02-29T01:00:00Z",
          batch: [event()],
        }),
        "invalid_batch",
      ],
      [
        "a number for distinct_id",
        body([event({ distinct_id: 7 })]),
        "request_parsing_error",
      ],
      [
        "a long number for distinct_id",
        body([event()]).replace('"user-1"', "9007199254740993"),
        "request_parsing_error",
      ],
    ] as const)("refuses %s with 400", ([, sent, error]) =>
      Effect.gen(function* test() {
        const response = yield* post({ body: sent });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ error });
      }),
    );

    it.effect.each([
      [
        "distinct_id",
        body([event()]).replace(
          '"distinct_id"',
          String.raw`"distinct\u005fid":"other","distinct_id"`,
        ),
      ],
      ["batch", body([event()]).replace('"batch"', '"batch":[],"batch"')],
    ] as const)("refuses a body that gives %s twice", ([field, sent]) =>
      Effect.gen(function* test() {
        const { written, sink } = capturing();
        const response = yield* post({ body: sent }, { sink });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({
          error: "request_parsing_error",
          error_description: `Failed to parse request body: duplicate field \`${field}\`.`,
        });
        expect(written).toEqual([]);
      }),
    );

    it.effect("takes repeated keys that aren't its own fields", () =>
      Effect.gen(function* test() {
        const twice = '"event":1,"event":2,"x":{"event":1,"event":2}';
        const response = yield* post({
          body: body([event({ properties: {} })])
            .replace('"properties":{}', `"properties":{${twice}},"x":1,"x":2`)
            .replace('"batch"', `"x":[{${twice}}],"batch"`),
        });
        expect(response.status).toBe(200);
      }),
    );

    it.effect(
      "logs how many events of an accepted request it drops, and why",
      () =>
        Effect.gen(function* () {
          const logs = capturedLogs();
          const response = yield* logs.capture(
            post({
              body: body([
                event(),
                event({ uuid: UUID_B, event: "" }),
                event({ uuid: UUID_C, event: "" }),
                event({ uuid: UUID_D, event: "$snapshot" }),
                event(),
                event(),
                event({ uuid: UUID_B, event: "" }),
              ]),
            }),
          );
          expect(response.status).toBe(200);
          expect(
            logs.lines.filter((line) =>
              line.includes("capture dropped events"),
            ),
          ).toEqual([
            expect.stringMatching(/"reason":"missing_event_name","count":2/u),
            expect.stringMatching(
              /"reason":"snapshot_requires_replay_endpoint","count":1/u,
            ),
            expect.stringMatching(/"reason":"duplicate","count":3/u),
          ]);
        }),
    );
  },
);

layer(app.testApp)(
  "capture v1 (/i/v1/analytics/events) outages and other methods",
  (it) => {
    it.effect("answers 503 with Retry-After when storage fails", () =>
      Effect.gen(function* test() {
        const answering = yield* Effect.forkChild(
          post(
            { body: body([event()]) },
            { database: app.unreachableDatabase },
          ),
        );
        yield* throughFailover;
        const response = yield* Fiber.join(answering);
        expect(response.status).toBe(503);
        expect(response.headers["retry-after"]).toBe("1");
        expect(response.body).toMatchObject({ error: "service_unavailable" });
      }),
    );

    it.effect("answers 503 when no storage is configured", () =>
      Effect.gen(function* test() {
        const response = yield* post(
          { body: body([event()]) },
          { sink: unavailableEventSink },
        );
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({ error: "service_unavailable" });
      }),
    );

    it.effect("answers a record the stream refuses with its status", () =>
      Effect.gen(function* test() {
        const invalid = yield* post(
          { body: body([event()]) },
          { sink: refusing(400) },
        );
        expect(invalid.status).toBe(400);
        expect(invalid.body).toEqual({
          error: "invalid_request",
          error_description: "Invalid capture record",
          error_uri: "https://posthog.com/docs/api",
        });
        const large = yield* post(
          { body: body([event()]) },
          { sink: refusing(413) },
        );
        expect(large.status).toBe(413);
        expect(large.body).toEqual({
          error: "payload_too_large",
          error_description: "Invalid capture record",
          error_uri: "https://posthog.com/docs/api",
        });
      }),
    );

    it.effect("answers a preflight and refuses GET", () =>
      Effect.gen(function* test() {
        const preflight = yield* post({
          method: "OPTIONS",
          headers: { origin: "http://localhost:3001" },
        });
        expect(preflight.status).toBe(200);
        expect((yield* post({ method: "GET", headers: {} })).status).toBe(405);
      }),
    );
  },
);
