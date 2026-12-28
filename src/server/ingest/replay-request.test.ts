import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import * as app from "../testing/app.ts";
import {
  MAX_REPLAY_BLOCK_BYTES,
  MAX_REPLAY_SESSIONS,
} from "./replay-request.ts";

const sessionId = (index: number) =>
  `0190a6f1-0000-7000-8000-${String(index).padStart(12, "0")}`;

const snapshot = (properties: Record<string, unknown>) => ({
  event: "$snapshot",
  properties: {
    distinct_id: "u1",
    $snapshot_data: [{ type: 3, timestamp: 1 }],
    ...properties,
  },
});

const record = (batch: readonly unknown[]) =>
  app.call("/s/", {
    method: "POST",
    body: JSON.stringify({ api_key: "phc_a", batch }),
  });

layer(app.testApp)("/s/ request checks", (it) => {
  it.effect("takes a long window id", () =>
    Effect.gen(function* test() {
      const answer = yield* record([
        snapshot({
          $session_id: sessionId(0),
          $window_id: "w".repeat(1025),
        }),
      ]);
      expect(answer.status).toBe(200);
    }),
  );

  it.effect(
    "refuses a request whose stored lines would outgrow a block's byte budget",
    () =>
      Effect.gen(function* test() {
        const answer = yield* record([
          snapshot({
            $session_id: sessionId(0),
            $window_id: "w".repeat(1024),
            $snapshot_data: Array.from({ length: 16_000 }, () => ({})),
          }),
        ]);
        expect(answer.status).toBe(400);
        expect(answer.text).toBe(
          `replay request would store more than ${MAX_REPLAY_BLOCK_BYTES} bytes`,
        );
      }),
  );

  it.effect(
    "leaves out of the byte budget a snapshot whose session id is invalid, as it stores nothing",
    () =>
      Effect.gen(function* test() {
        const answer = yield* record([
          snapshot({
            $session_id: "../not-a-session",
            $window_id: "w".repeat(1024),
            $snapshot_data: Array.from({ length: 16_000 }, () => ({})),
          }),
        ]);
        expect(answer.status).toBe(200);
      }),
  );

  it.effect("counts a session once, whatever the case of its ID", () =>
    Effect.gen(function* test() {
      const answer = yield* record(
        Array.from({ length: MAX_REPLAY_SESSIONS }, (_unused, index) =>
          sessionId(index),
        ).flatMap((id) => [
          snapshot({ $session_id: id }),
          snapshot({ $session_id: id.toUpperCase() }),
        ]),
      );
      expect(answer.status).toBe(200);
    }),
  );

  it.effect("counts only valid session ids toward the session cap", () =>
    Effect.gen(function* test() {
      const answer = yield* record([
        ...Array.from({ length: MAX_REPLAY_SESSIONS }, (_unused, index) =>
          snapshot({ $session_id: sessionId(index) }),
        ),
        snapshot({}),
        snapshot({ $session_id: "../not-a-session" }),
      ]);
      expect(answer.status).toBe(200);
    }),
  );
});
