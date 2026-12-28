import { Duration, Effect } from "effect";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import {
  PRIMARY_FAILOVER,
  RECONNECT_SPACING,
} from "../ingest/failover-retry.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import type { TokenCacheLimits } from "../ingest/token-authority.ts";
import { makeTokenCache } from "../ingest/token-authority.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { call } from "./app.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { scriptedPg } from "./scripted-pg.ts";

export const refused = new SqlError({
  reason: new ConnectionError({
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    }),
    message: "PgConnection: Failed to connect",
    operation: "connect",
  }),
});

export const digestOf = (token: string) =>
  tokenDigest(token).pipe(Effect.provide(WebCryptoLayer));

export const projectRow = (
  digest: string,
  id: number,
  settings: object = {},
) => ({
  id: String(id),
  digest,
  anonymizeIps: false,
  settings,
});

export type Answer = (
  query: number,
) => Effect.Effect<readonly object[], SqlError>;

export const rows =
  (answer: readonly object[]): Answer =>
  () =>
    Effect.succeed(answer);

export const down: Answer = () => Effect.fail(refused);

export const isolate = (limits: TokenCacheLimits, answer: Answer) => {
  const postgres = { answer, queries: 0 };
  const fake = scriptedPg(() => postgres.answer(++postgres.queries));
  const authority = Effect.runSync(makeTokenCache(limits));
  const sent: StreamRecord[] = [];
  const sink = pipelineEventSink(
    { database: fake, tokens: authority },
    pipelineEventStream({
      send(records) {
        sent.push(...records);
        return Promise.resolve();
      },
    }),
    bucketReplayStore(memoryBucket()),
  );
  const resources = { database: fake, sink, tokens: authority };
  const capture = (token: string, event: string) =>
    call(
      "/e/",
      {
        method: "POST",
        body: JSON.stringify({
          event,
          properties: { token, distinct_id: "visitor" },
        }),
      },
      resources,
    );
  const flags = (token: string) =>
    call(
      "/flags/?v=2&config=true",
      {
        method: "POST",
        body: JSON.stringify({ token, distinct_id: "visitor" }),
      },
      resources,
    );
  const config = (token: string) =>
    call(`/array/${token}/config`, {}, resources);
  return {
    postgres,
    fake,
    authority,
    sent,
    resources,
    capture,
    flags,
    config,
  };
};

const PAST_FAILOVER = Duration.toMillis(
  Duration.sum(PRIMARY_FAILOVER, Duration.times(RECONNECT_SPACING, 2)),
);

export const throughFailover = Effect.gen(function* () {
  for (let elapsed = 0; elapsed <= PAST_FAILOVER; elapsed += 50) {
    yield* TestClock.withLive(Effect.sleep(Duration.millis(5)));
    yield* TestClock.adjust(Duration.millis(50));
  }
});

export const settle = TestClock.withLive(Effect.sleep(Duration.millis(5)));

export const oneSecond = Effect.gen(function* () {
  for (let elapsed = 0; elapsed < 1000; elapsed += 100) {
    yield* settle;
    yield* TestClock.adjust(Duration.millis(100));
  }
});

export const sentEvents = (sent: readonly StreamRecord[]) =>
  sent.map((record) => [record.event, record.project_id]);

export const queried = (
  postgres: { readonly queries: number },
  count: number,
) =>
  Effect.gen(function* () {
    while (postgres.queries < count) {
      yield* settle;
    }
  });
