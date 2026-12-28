import { ConfigProvider, Effect, Layer, Schema } from "effect";

import { postgresDatabase } from "../../db/database.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { bucketReplayStore, ReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "./admin-database.ts";
import { call } from "./app.ts";
import { ask, OWNER_KEY, query, resetDashboards } from "./dashboards.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { ProjectedStream, resetSentRows } from "./projected-stream.ts";
import { testDatabaseLayer } from "./test-database.ts";

const MARKER = "Zq7MarkerXv9";

const decodeProject = Schema.decodeUnknownSync(
  Schema.Struct({ ingested_event: Schema.Boolean }),
);

export const pooled = postgresDatabase(testDatabaseLayer(8)).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);

export const sinkOn = (database: typeof pooled) =>
  ProjectedStream.pipe(
    Layer.provide(WebCryptoLayer),
    Layer.provide(
      Layer.merge(
        database,
        Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
      ),
    ),
  );

export const services = Layer.mergeAll(sinkOn(adminLayer), adminLayer);

export const ingestedEvent = (project = 1, key = OWNER_KEY) =>
  Effect.map(
    ask("", { key, project }),
    ({ body }) => decodeProject(body).ingested_event,
  );

export const arrived = (project = 1) =>
  Effect.map(
    query<{ readonly first: string | null }>(
      `select to_char(events_first_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as first
        from project_arrivals where project_id = ${project}`,
    ),
    ([row]) => row?.first ?? null,
  );

export const capture = (path: string, body: unknown, headers = {}) =>
  call(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    { database: adminLayer },
  );

export const event = (token: string, name: string, extra: object = {}) => ({
  event: name,
  properties: {
    token,
    distinct_id: `user-${MARKER}`,
    $current_url: `https://example.com/${MARKER}`,
    ...extra,
  },
  timestamp: "2026-12-07T12:00:00.000Z",
});

interface At {
  readonly timestamp: string;
  readonly receivedAt: string;
}

let counter = 0;
export const ingested = (
  token: string,
  name: string,
  at: At,
  properties: Record<string, unknown> = {},
): IngestEvent => {
  counter += 1;
  return {
    token,
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId: "user-1",
    properties,
    ...at,
  };
};

export const write = (events: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(events, { replay: true }));

export const snapshot = (session: string, ms: number) => ({
  $session_id: session,
  $snapshot_data: [{ type: 3, timestamp: ms }],
});

export const at = (receivedAt: string, timestamp = receivedAt): At => ({
  timestamp,
  receivedAt,
});

export const resetFirstRun = () =>
  resetDashboards().pipe(
    Effect.tap(() => Effect.sync(resetSentRows)),
    Effect.provide(adminLayer),
  );
