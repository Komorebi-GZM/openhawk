import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import { clickAt, recorder } from "../testing/recorder.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;

const Numbers = Schema.Struct({
  start_time: Schema.String,
  end_time: Schema.String,
  recording_duration: Schema.Finite,
  active_seconds: Schema.Finite,
  click_count: Schema.Finite,
  keypress_count: Schema.Finite,
  console_error_count: Schema.Finite,
});
const numbers = Schema.decodeUnknownSync(Numbers);
const listed = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({ id: Schema.String, ...Numbers.fields }),
    ),
  }),
);
onEachDatabase("Recordings at server time", (it) => {
  it.effect("gives the times of a clock seven hours fast corrected", () =>
    Effect.gen(function* () {
      const { record, read } = yield* recorder;
      const now = Date.now();
      const start = now - 60_000;
      yield* record("fast", now + 7 * HOUR, [
        {
          type: 4,
          data: { href: "https://a.test/" },
          timestamp: start + 7 * HOUR,
        },
        { type: 2, data: {}, timestamp: start + 7 * HOUR + 1000 },
      ]);
      const { status, body } = yield* read("fast/");
      expect(status).toBe(200);
      expect(body).toMatchObject({
        start_time: new Date(start).toISOString().replace("Z", "000Z"),
      });
      const { text } = yield* read(
        "fast/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=0",
      );
      expect(
        text
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([
        [
          "w1",
          {
            type: 4,
            data: { href: "https://a.test/" },
            timestamp: start,
            clock_error_minutes: 420,
          },
        ],
        [
          "w1",
          {
            type: 2,
            data: {},
            timestamp: start + 1000,
            clock_error_minutes: 420,
          },
        ],
      ]);
    }),
  );

  it.effect("makes no recording of frames without a time alone", () =>
    Effect.gen(function* () {
      const { record, read } = yield* recorder;
      const now = Date.now();
      yield* record("untimed", now, [{ type: 3, data: {} }]);
      yield* record("timed", now, [
        { type: 3, data: {} },
        { type: 3, data: {}, timestamp: now - 1000 },
      ]);
      expect((yield* read("untimed/")).status).toBe(404);
      expect((yield* read("timed/")).status).toBe(200);
    }),
  );

  it.effect("keep the retention that was set when they began", () =>
    Effect.gen(function* () {
      const { ask, read, record } = yield* recorder;
      const at = Date.now() - HOUR;
      yield* record("before", Date.now(), clickAt(at));
      const { status } = yield* ask("", "PATCH", {
        session_recording_retention_period: "5y",
      });
      expect(status).toBe(200);
      yield* record("before", Date.now(), clickAt(at + 3000));
      yield* record("after", Date.now(), clickAt(at));
      expect((yield* read("before/")).body).toMatchObject({
        retention_period_days: 30,
        recording_duration: 3,
      });
      expect((yield* read("after/")).body).toMatchObject({
        retention_period_days: 1825,
      });
    }),
  );

  it.effect(
    "last as long as they play when two requests round one clock differently, in either order",
    () =>
      Effect.gen(function* () {
        const { read, record } = yield* recorder;
        const ahead = 150_000;
        const at = Date.now() - 10 * MINUTE;
        const parts = [
          {
            skew: ahead + 2000,
            frames: [
              {
                type: 4,
                data: { href: "https://a.test/" },
                timestamp: at,
              },
              { type: 2, data: {}, timestamp: at + 5 },
            ],
          },
          {
            skew: ahead - 2000,
            frames: [
              {
                type: 3,
                data: { source: 2, type: 2 },
                timestamp: at + 1000,
              },
            ],
          },
        ];
        for (const [session, sent] of [
          ["forward", parts],
          ["backward", parts.toReversed()],
        ] as const) {
          for (const { skew, frames } of sent) {
            yield* record(session, Date.now() + skew, frames);
          }
        }
        const { results } = listed((yield* read("")).body);
        expect(
          results.map(({ id, recording_duration, start_time }) => [
            id,
            recording_duration,
            Date.parse(start_time),
          ]),
        ).toEqual([
          ["backward", 1, at],
          ["forward", 1, at - 5 * MINUTE],
        ]);
        for (const session of ["forward", "backward"]) {
          expect(numbers((yield* read(`${session}/`)).body)).toMatchObject({
            recording_duration: 1,
          });
        }
      }),
  );
});
