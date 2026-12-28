import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { call } from "./app.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { scriptedPg } from "./scripted-pg.ts";
import type { Answer } from "./scripted-pg.ts";
import { freshTokens } from "./token-cache.ts";

export const token = "phc_a";
export const date = "2026-01-01T00:00:00.000Z";
export const utf8 = (text: string) => new TextEncoder().encode(text).byteLength;
export const sentBytes = (page: readonly StreamRecord[] | undefined) =>
  utf8(JSON.stringify(page));

export const setup = () => {
  const bucket = memoryBucket();
  const pages: StreamRecord[][] = [];
  const statements: string[] = [];
  const query: Answer = (sql) => {
    statements.push(sql.trim());
    return tokenDigest(token).pipe(
      Effect.map((digest) => [
        {
          id: "42",
          erased: [],
          digest,
          anonymizeIps: false,
          settings: { session_recording_opt_in: true },
          recordingSet: true,
          recordingOptIn: true,
        },
      ]),
      Effect.provide(WebCryptoLayer),
    );
  };
  const pg = scriptedPg(query);
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream({
      send(rows) {
        pages.push(structuredClone(rows));
        return Promise.resolve();
      },
    }),
    bucketReplayStore(bucket),
  );
  return { sink, pages, bucket, statements };
};

export const uuid = (index: number) =>
  `0193f6d2-7c1e-7000-8000-${index.toString(16).padStart(12, "0")}`;
export const eventText = (index: number, props: string) =>
  `{"event":"e${index}","uuid":"${uuid(index)}","timestamp":"${date}","properties":{"distinct_id":"u",${props}}}`;
export const batchText = (...events: string[]) =>
  `{"api_key":"${token}","batch":[${events.join(",")}]}`;
export const post = (
  path: string,
  body: string,
  sink: ReturnType<typeof setup>["sink"],
) => call(path, { method: "POST", body }, { sink });

export const v1 = (body: string, sink: ReturnType<typeof setup>["sink"]) =>
  call(
    "/i/v1/analytics/events",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "posthog-node/6.8.3",
        "posthog-sdk-info": "posthog-node/6.8.3",
        "posthog-attempt": "1",
        "posthog-request-id": "0193f6d2-7c1e-7000-8000-0000000000ff",
        "posthog-request-timestamp": date,
      },
      body,
    },
    { sink },
  );
export const v1Event = (index: number, props: string) =>
  `{"event":"e${index}","uuid":"${uuid(index)}","distinct_id":"u","timestamp":"${date}","properties":{${props}}}`;
export const v1Batch = (...events: string[]) =>
  `{"created_at":"${date}","batch":[${events.join(",")}]}`;

export const kafkaRefusal = {
  status: 413,
  type: "text/plain; charset=utf-8",
  text: "maximum event size exceeded: Event rejected by kafka during send",
};
