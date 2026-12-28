import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { call, testApp } from "../testing/app.ts";
import { failingD1 } from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_brief";

const captured = (messages: readonly string[]) =>
  Effect.gen(function* () {
    const { database, db, seen } = yield* failingD1(messages);
    const digest = yield* tokenDigest(token).pipe(
      Effect.provide(WebCryptoLayer),
    );
    yield* Effect.promise(() =>
      db
        .prepare(
          "insert into projects (id, token, token_digest, name) values (7, ?, ?, 'brief')",
        )
        .bind(token, digest)
        .run(),
    );
    const sent: StreamRecord[] = [];
    const sink = pipelineEventSink(
      {
        database,
        tokens: freshTokens(),
      },
      pipelineEventStream({
        send(records) {
          sent.push(...records);
          return Promise.resolve();
        },
      }),
      bucketReplayStore(memoryBucket()),
    );
    const { status } = yield* call(
      "/e/",
      {
        method: "POST",
        body: JSON.stringify({
          event: "signup",
          properties: { token, distinct_id: "ann" },
        }),
      },
      { sink },
    );
    return {
      status,
      lookups: seen.statements,
      sent: sent.map((record) => [record.event, record.project_id]),
    };
  }).pipe(Effect.provide(testApp));

it.live("sends an event once after D1 fails its project lookup briefly", () =>
  Effect.gen(function* () {
    expect(
      yield* captured([
        "D1_ERROR: Network connection lost.",
        "D1_ERROR: Internal error in D1 DB storage caused object to be reset.",
      ]),
    ).toEqual({ status: 200, lookups: 3, sent: [["signup", 7]] });
  }),
);

it.live("does not repeat a project lookup that D1 refuses as overloaded", () =>
  Effect.gen(function* () {
    expect(
      yield* captured([
        "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
      ]),
    ).toEqual({ status: 503, lookups: 1, sent: [] });
  }),
);
