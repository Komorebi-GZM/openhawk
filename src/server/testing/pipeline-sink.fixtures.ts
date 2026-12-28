import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { scriptedPg } from "./scripted-pg.ts";
import type { Answer } from "./scripted-pg.ts";
import { freshTokens } from "./token-cache.ts";

export const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

export const token = "phc_a";
export const date = "2026-01-01T00:00:00.000Z";
export const item: IngestEvent = {
  token,
  uuid: "0193f6d2-7c1e-7000-8000-000000000005",
  event: "signup",
  distinctId: "u",
  timestamp: date,
  receivedAt: date,
  properties: { $set: { email: "test" }, $ip: "192.0.2.1" },
};

export const actorSnapshot = (distinctId: string, uuid: string) => ({
  ...item,
  uuid,
  distinctId,
  event: "$snapshot",
  properties: {
    $session_id: "switch",
    $snapshot_data: [{ timestamp: Date.parse(date), payload: distinctId }],
  },
});

export const setup = (
  erased: string[] = [],
  upload: Effect.Effect<void> = Effect.void,
) => {
  const bucket = memoryBucket();
  const store = bucketReplayStore(bucket);
  const pages: StreamRecord[][] = [];
  const statements: string[] = [];
  const state = { active: true, failAt: 0 };
  const query: Answer = (sql) => {
    statements.push(sql.trim());
    if (sql.trim().startsWith('select d.session_id as "sessionId"')) {
      return Effect.succeed(erased.map((sessionId) => ({ sessionId })));
    }
    return tokenDigest(token).pipe(
      Effect.map((digest) =>
        state.active
          ? [
              {
                id: "42",
                erased,
                digest,
                anonymizeIps: true,
                settings: { session_recording_opt_in: true },
                recordingSet: true,
                recordingOptIn: true,
              },
            ]
          : [],
      ),
      Effect.provide(WebCryptoLayer),
    );
  };
  const pg = scriptedPg(query);
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream({
      send(rows) {
        pages.push(rows);
        return pages.length === state.failAt
          ? Promise.reject(new Error("Too many subrequests."))
          : Promise.resolve();
      },
    }),
    {
      ...store,
      put: (chunk, deadline) =>
        Effect.andThen(upload, store.put(chunk, deadline)),
    },
  );
  return { sink, pages, bucket, state, statements };
};
