import { expect, layer } from "@effect/vitest";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";

import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import type { IngestEvent } from "./envelope.ts";
import { EventSink } from "./event-sink.ts";

const startedAt = Effect.andThen(
  TestClock.setTime(Date.UTC(2026, 11, 8, 12)),
  Clock.currentTimeMillis,
);

const call = (path: string, sent: Sent, sink: EventSink["Service"]) =>
  app.call(path, sent, { sink });

layer(app.testApp)("capture clock skew", (it) => {
  it.effect.each(["/e/", "/i/v0/e/", "/batch/", "/capture/", "/s/"])(
    "corrects a fast client clock on %s by the _ query parameter",
    (path) =>
      Effect.gen(function* test() {
        const written: IngestEvent[] = [];
        const sink = EventSink.of({
          write: (events) =>
            Effect.sync(() => {
              written.push(...events);
            }),
        });
        const ahead = 7 * 60 * 60 * 1000;
        const before = yield* startedAt;
        const clientNow = before + ahead;
        const answer = yield* call(
          `${path}?ver=1.395.0&_=${clientNow}`,
          {
            method: "POST",
            body: JSON.stringify([
              {
                event: path === "/s/" ? "$snapshot" : "$pageview",
                properties: {
                  token: "phc_a",
                  distinct_id: "u",
                  $session_id: "s1",
                  $snapshot_data: [{ type: 2, timestamp: clientNow - 1000 }],
                },
                timestamp: new Date(clientNow - 1000).toISOString(),
              },
            ]),
          },
          sink,
        );
        const after = yield* Clock.currentTimeMillis;
        expect(answer.status).toBe(200);
        const stamped = Date.parse(written[0]?.timestamp ?? "");
        expect(stamped).toBeGreaterThanOrEqual(before - 1000);
        expect(stamped).toBeLessThanOrEqual(after - 1000);
      }),
  );

  it.effect(
    "times a recording request by its first snapshot's sent_at over _",
    () =>
      Effect.gen(function* test() {
        const written: IngestEvent[] = [];
        const sink = EventSink.of({
          write: (events) =>
            Effect.sync(() => {
              written.push(...events);
            }),
        });
        const hour = 60 * 60 * 1000;
        const before = yield* startedAt;
        const firstClock = before + 3 * hour;
        const answer = yield* call(
          `/s/?_=${before + 7 * hour}`,
          {
            method: "POST",
            body: JSON.stringify([
              {
                event: "$snapshot",
                sent_at: new Date(firstClock).toISOString(),
                properties: {
                  token: "phc_a",
                  distinct_id: "u",
                  $snapshot_data: [{ type: 2, timestamp: firstClock }],
                },
                timestamp: new Date(firstClock - 1000).toISOString(),
              },
              {
                event: "$snapshot",
                sent_at: new Date(before + 5 * hour).toISOString(),
                properties: {
                  token: "phc_a",
                  distinct_id: "u",
                  $snapshot_data: [{ type: 2, timestamp: firstClock }],
                },
                timestamp: new Date(firstClock - 500).toISOString(),
              },
            ]),
          },
          sink,
        );
        const after = yield* Clock.currentTimeMillis;
        expect(answer.status).toBe(200);
        const stamped = written.map(({ timestamp }) => Date.parse(timestamp));
        expect(stamped[0]).toBeGreaterThanOrEqual(before - 1000);
        expect(stamped[0]).toBeLessThanOrEqual(after - 1000);
        expect(stamped[1]).toBeGreaterThanOrEqual(before - 500);
        expect(stamped[1]).toBeLessThanOrEqual(after - 500);
      }),
  );

  it.effect.each([
    {
      clock: "a batch's own sent_at, an OpenHawk extension",
      wrapped: true,
      hoursFast: 3,
    },
    { clock: "the _ query parameter", wrapped: false, hoursFast: 7 },
  ])(
    "falls back on $clock when a recording request's first snapshot sent_at is malformed",
    ({ wrapped, hoursFast }) =>
      Effect.gen(function* test() {
        const written: IngestEvent[] = [];
        const sink = EventSink.of({
          write: (events) =>
            Effect.sync(() => {
              written.push(...events);
            }),
        });
        const hour = 60 * 60 * 1000;
        const before = yield* startedAt;
        const clientNow = before + hoursFast * hour;
        const snapshot = {
          event: "$snapshot",
          sent_at: "soon",
          properties: {
            token: "phc_a",
            distinct_id: "u",
            $snapshot_data: [{ type: 2, timestamp: clientNow }],
          },
          timestamp: new Date(clientNow - 1000).toISOString(),
        };
        const answer = yield* call(
          `/s/?_=${before + 7 * hour}`,
          {
            method: "POST",
            body: JSON.stringify(
              wrapped
                ? {
                    api_key: "phc_a",
                    sent_at: new Date(before + 3 * hour).toISOString(),
                    batch: [snapshot],
                  }
                : [snapshot],
            ),
          },
          sink,
        );
        const after = yield* Clock.currentTimeMillis;
        expect(answer.status).toBe(200);
        const stamped = Date.parse(written[0]?.timestamp ?? "");
        expect(stamped).toBeGreaterThanOrEqual(before - 1000);
        expect(stamped).toBeLessThanOrEqual(after - 1000);
      }),
  );

  it.effect("refuses an event whose offset is not a finite number", () =>
    Effect.gen(function* test() {
      const written: IngestEvent[] = [];
      const sink = EventSink.of({
        write: (events) =>
          Effect.sync(() => {
            written.push(...events);
          }),
      });
      const answer = yield* call(
        "/e/",
        {
          method: "POST",
          body: '[{"event":"x","offset":1e999,"properties":{"token":"phc_a","distinct_id":"u"}}]',
        },
        sink,
      );
      expect([answer.status, written]).toEqual([400, []]);
    }),
  );
});
