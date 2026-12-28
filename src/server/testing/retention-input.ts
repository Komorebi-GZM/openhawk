import { PgClient } from "@effect/sql-pg";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import type { RetentionLimits } from "../storage/retention.ts";
import { RETENTION_LIMITS, enforceRetention } from "../storage/retention.ts";

export const DAY = 86_400_000;
export const NOW = new Date("2027-03-01T00:00:00.000Z");
export const daysAgo = (days: number): string =>
  new Date(NOW.getTime() - days * DAY).toISOString();

export const retain = (limits: RetentionLimits = RETENTION_LIMITS) =>
  Effect.gen(function* retainAtNow() {
    yield* TestClock.setTime(NOW.getTime());
    return yield* enforceRetention(NOW, limits);
  }).pipe(Effect.provide(TestClock.layer()));

let counter = 0;
const event = (
  token: string,
  name: string,
  timestamp: string,
  properties: Record<string, unknown> = {},
): IngestEvent => {
  counter += 1;
  return {
    token,
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId: "user-1",
    properties,
    timestamp,
    receivedAt: timestamp,
  };
};

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

const record = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, { replay: true }));

export const recording = (token: string, sessionId: string, days: number) =>
  Effect.gen(function* writeRecording() {
    const timestamp = daysAgo(days);
    const snapshot = (offset: number) =>
      event(token, "$snapshot", timestamp, {
        $session_id: sessionId,
        $snapshot_data: [
          { type: 3, timestamp: Date.parse(timestamp) + offset },
        ],
      });
    yield* record([snapshot(0)]);
    yield* record([snapshot(1000)]);
    const sql = yield* PgClient.PgClient;
    yield* sql`update session_recordings set created_at = ${timestamp} where session_id = ${sessionId}`;
  });

export const pageview = (token: string, days: number) =>
  write([event(token, "$pageview", daysAgo(days))]);
