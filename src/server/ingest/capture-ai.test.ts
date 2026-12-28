import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { testApp } from "../testing/app.ts";
import {
  body,
  capturing,
  event,
  post,
  UUID_A,
  UUID_B,
} from "./capture-v1.test-support.ts";

const sendTo = (path: string) =>
  Effect.gen(function* () {
    const { written, sink } = capturing();
    const answer = yield* post(
      {
        path,
        body: body([event(), event({ uuid: UUID_B, event: "$ai_span" })]),
      },
      { sink },
    );
    return { answer, names: written.map((each) => each.event) };
  });

const sentByPython = (name: string, path: string) =>
  Effect.gen(function* () {
    const { written, sink } = capturing();
    const at = "2026-12-18T12:00:00.000000+00:00";
    const answer = yield* post(
      {
        path,
        body: JSON.stringify({
          batch: [
            {
              properties: { $ai_model: "gpt-4o", $lib: "posthog-python" },
              timestamp: at,
              distinct_id: "ann",
              event: "$ai_generation",
              uuid: UUID_A,
            },
            {
              properties: {},
              timestamp: at,
              distinct_id: "ann",
              event: name,
              uuid: UUID_B,
            },
          ],
          historical_migration: false,
          sent_at: at,
          api_key: "phc_test",
        }),
      },
      { sink },
    );
    return { answer, names: written.map((each) => each.event) };
  });

layer(testApp)("capture v1 for AI events", (it) => {
  it.effect.each(["/i/v1/ai/events", "/i/v1/ai/events/"])(
    "%s stores AI events and drops the others beside them",
    (path) =>
      Effect.gen(function* () {
        const { answer, names } = yield* sendTo(path);
        expect(answer.body).toEqual({
          results: {
            [UUID_A]: { result: "drop", details: "misrouted_event" },
            [UUID_B]: { result: "ok" },
          },
        });
        expect(names).toEqual(["$ai_span"]);
      }),
  );

  it.effect.each(["/i/v1/ai/events", "/i/v0/ai/batch/"])(
    "%s keeps every digit of long numeric trace and span IDs",
    (path) =>
      Effect.gen(function* () {
        const { written, sink } = capturing();
        const ids = `{"$ai_trace_id":9007199254740992,"$ai_parent_id":9007199254740993,"$ai_span_id":9007199254740995,"$ai_generation_id":9007199254740997,"$ai_session_id":-9007199254740993,"$ai_input_tokens":9007199254740993}`;
        const sent = body([event({ event: "$ai_generation", properties: 0 })]);
        yield* post(
          {
            path,
            body: sent
              .replace('"properties":0', `"properties":${ids}`)
              .replace("{", '{"api_key":"phc_v1",'),
          },
          { sink },
        );
        expect(written[0]?.properties).toMatchObject({
          $ai_trace_id: "9007199254740992",
          $ai_parent_id: "9007199254740993",
          $ai_span_id: "9007199254740995",
          $ai_generation_id: "9007199254740997",
          $ai_session_id: "-9007199254740993",
          $ai_input_tokens: 9_007_199_254_740_992,
        });
      }),
  );

  it.effect("measures an AI event without the person updates it drops", () =>
    Effect.gen(function* () {
      const { sink } = capturing();
      const properties = {
        $ai_input: "a".repeat(400_000),
        $current_url: `https://example.test/?q=${"b".repeat(200_000)}`,
      };
      const answer = yield* post(
        {
          body: body([
            event({ event: "$ai_generation", properties }),
            event({ uuid: UUID_B, properties }),
          ]),
        },
        { sink },
      );
      expect(answer.body).toEqual({
        results: {
          [UUID_A]: { result: "ok" },
          [UUID_B]: { result: "drop", details: "event_too_big" },
        },
      });
    }),
  );

  it.effect("the path for all events still takes both", () =>
    Effect.gen(function* () {
      const { names } = yield* sendTo("/i/v1/analytics/events");
      expect(names).toEqual(["signed_up", "$ai_span"]);
    }),
  );

  it.effect.each(["/i/v0/ai/batch", "/i/v0/ai/batch/"])(
    "%s stores the batch that posthog-python 7 sends",
    (path) =>
      Effect.gen(function* () {
        const { answer, names } = yield* sentByPython("$ai_span", path);
        expect(answer.status).toBe(200);
        expect(names).toEqual(["$ai_generation", "$ai_span"]);
      }),
  );

  it.effect("the older AI path refuses a batch with another event", () =>
    Effect.gen(function* () {
      const { answer, names } = yield* sentByPython(
        "signed_up",
        "/i/v0/ai/batch/",
      );
      expect(answer.status).toBe(400);
      expect(answer.body).toBe(
        "event signed_up is not an AI event; send it to the analytics endpoint",
      );
      expect(names).toEqual([]);
    }),
  );

  it.effect.each([
    "/i/v0/ai",
    "/i/v0/ai/",
    "/i/v0/ai/otel",
    "/i/v0/ai/otel/v1/traces",
    "/i/v0/ai/batch/more",
    "/i/v0",
    "/i/v1/logs",
    "/i/v1/traces",
    "/i/v2/events",
    "/i/",
  ])("%s isn't served", (path) =>
    Effect.gen(function* () {
      const { answer, names } = yield* sendTo(path);
      expect(answer.status).toBe(404);
      expect(names).toEqual([]);
    }),
  );
});
