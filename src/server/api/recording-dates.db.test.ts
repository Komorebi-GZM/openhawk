import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";
import { DAY_MS } from "./recording-body.ts";

const SESSION = "0190a6f1-0000-7000-8000-000000000001";
const KEY = "phx_dates";

const setUp = Effect.gen(function* () {
  yield* addProject("phc_a", { settings: { session_recording_opt_in: true } });
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const send = (times: readonly number[], sentAt: "body" | "query" = "body") =>
    Effect.gen(function* () {
      const now = Date.now();
      const { status } = yield* api.call(
        sentAt === "query" ? `/s/?sent_at=${now}` : "/s/",
        {
          method: "POST",
          body: JSON.stringify([
            {
              event: "$snapshot",
              ...(sentAt === "body"
                ? { sent_at: new Date(now).toISOString() }
                : {}),
              properties: {
                token: "phc_a",
                distinct_id: "ann",
                $session_id: SESSION,
                $window_id: "w1",
                $snapshot_data: times.map((timestamp) => ({
                  type: 3,
                  data: {},
                  timestamp,
                })),
              },
            },
          ]),
        },
      );
      expect(status).toBe(200);
      yield* api.fold;
    });
  const get = (path: string) =>
    api.call(`/api/projects/1/${path}`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
  return {
    send,
    recording: get(`session_recordings/${SESSION}`),
    list: get("session_recordings"),
    lines: Effect.map(
      get(
        `session_recordings/${SESSION}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=1`,
      ),
      ({ status, text }) => ({ status, lines: text.split("\n") }),
    ),
  };
});

const Dates = Schema.Struct({
  start_time: Schema.String,
  expiry_time: Schema.String,
});
const datesOf = Schema.decodeUnknownEffect(Dates);

onEachDatabase("the dates of a recording", (it) => {
  it.effect.each([
    ["40 days old", "body", (now: number) => [now - 40 * DAY_MS]],
    ["40 days old", "query", (now: number) => [now - 40 * DAY_MS]],
    ["7 days old", "body", (now: number) => [now - 7 * DAY_MS]],
    ["from 1970", "body", () => [1]],
    ["40 days old and new", "body", (now: number) => [now - 40 * DAY_MS, now]],
  ] as const)(
    "stay as they are when a later block has times %s, with its sending time in the %s",
    ([, sentAt, times]) =>
      Effect.gen(function* () {
        const { send, recording, list, lines } = yield* setUp;
        const now = Date.now();
        const first = [now - 2000, now - 1000];
        const later = times(now);
        yield* send(first);
        const before = yield* recording;
        expect(before).toMatchObject({
          status: 200,
          body: { recording_ttl: 30 },
        });
        yield* send(later, sentAt);
        const dates = yield* datesOf(before.body);
        const after = yield* recording;
        expect(after.status).toBe(200);
        expect(yield* datesOf(after.body)).toEqual(dates);
        expect((yield* list).body).toMatchObject({
          results: [{ id: SESSION, start_time: dates.start_time }],
        });
        expect(yield* lines).toEqual({
          status: 200,
          lines: [...later, ...first].map((timestamp) =>
            JSON.stringify(["w1", { type: 3, data: {}, timestamp }]),
          ),
        });
      }),
  );

  it.effect("are those of arrival when all of it comes 7 days late", () =>
    Effect.gen(function* () {
      const { send, recording } = yield* setUp;
      const arrived = Date.now();
      yield* send([arrived - 10 * DAY_MS, arrived - 10 * DAY_MS + 5000]);
      const { status, body } = yield* recording;
      expect(status).toBe(200);
      const { start_time } = yield* datesOf(body);
      expect(Date.parse(start_time)).toBeGreaterThanOrEqual(arrived);
      expect(body).toMatchObject({
        end_time: start_time,
        recording_duration: 0,
        recording_ttl: 30,
      });
    }),
  );
});
