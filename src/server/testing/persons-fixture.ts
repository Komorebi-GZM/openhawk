import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import type { WriteOptions } from "../ingest/event-sink.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { SymbolStore, bucketSymbolStore } from "../storage/symbol-store.ts";
import { adminLayer } from "./admin-database.ts";
import type { Sent } from "./app.ts";
import * as app from "./app.ts";
import { hashedKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { ProjectedStream } from "./projected-stream.ts";

export const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
export const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

export const retentionStores = Layer.mergeAll(
  adminLayer,
  Layer.succeed(ReplayStore, replays),
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
);

const KEY = "phx_test_key";
export const ANON = "0193f6d2-0000-7000-8000-00000000a001";

export const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

export const count = (text: string) =>
  query<{ readonly count: number }>(
    `select count(*)::int as count from ${text}`,
  ).pipe(Effect.map((rows) => rows.at(0)?.count ?? -1));

let counter = 0;
export const event = (
  name: string,
  distinctId: string,
  properties: Record<string, unknown> = {},
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId,
    properties,
    timestamp: "2026-12-07T12:00:00.000Z",
    receivedAt: "2026-12-07T12:00:01.000Z",
  };
};

export const write = (batch: readonly IngestEvent[], options?: WriteOptions) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, options));

export interface CallInit {
  readonly method?: Sent["method"];
  readonly key?: string | null;
  readonly body?: unknown;
}

export const call = (path: string, init: CallInit = {}) => {
  const key = init.key === undefined ? KEY : init.key;
  return app
    .call(
      `/api/projects${path}`,
      {
        ...(init.method === undefined ? {} : { method: init.method }),
        headers: {
          ...(key === null ? {} : { authorization: `Bearer ${key}` }),
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      { database: adminLayer, replays },
    )
    .pipe(
      Effect.map(({ status, body }) => ({
        status,
        body: body ?? undefined,
      })),
    );
};

const PersonList = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});
export const ErrorBody = Schema.Struct({ detail: Schema.String });

export const personIdOf = (distinctId: string) =>
  Effect.gen(function* personId() {
    const { body } = yield* call(`/1/persons/?distinct_id=${distinctId}`);
    const list = yield* Schema.decodeUnknownEffect(PersonList)(body);
    const id = list.results.at(0)?.id;
    if (id === undefined) {
      return yield* Effect.die(new Error(`no person for ${distinctId}`));
    }
    return id;
  });

export const snapshot = (sessionId: string) => ({
  $session_id: sessionId,
  $window_id: `${sessionId}-window`,
  $snapshot_data: [{ type: 3, data: { source: 1 }, timestamp: 1_765_000_000 }],
});

export const objectsOf = (sessionId: string): string[] =>
  [...bucket.objects.keys()].filter((key) =>
    key.startsWith(`p/1/s/${sessionId}/`),
  );

export const resetPersons = Effect.gen(function* reset() {
  bucket.objects.clear();
  bucket.control.failing = false;
  bucket.control.deletesLeft = Number.POSITIVE_INFINITY;
  yield* query(
    "truncate basin_receipts, basin_retention, basin_erasure, event_deletions, person_distinct_ids, persons, session_recordings, error_issues, api_keys, projects restart identity cascade",
  );
  yield* query(
    "insert into projects (token, name, settings) values ('phc_test', 'test', jsonb_build_object('session_recording_opt_in', true)), ('phc_other', 'other', jsonb_build_object('session_recording_opt_in', true))",
  );
  yield* query(
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
  );
  yield* write(
    [
      event("$pageview", ANON),
      event("$identify", "user-1", { $anon_distinct_id: ANON }),
      event("signup", "user-1", { $session_id: "s1" }),
      event("$snapshot", "user-1", snapshot("s1")),
      event("$pageview", "user-2"),
      event("$snapshot", "user-2", snapshot("s2")),
    ],
    { replay: true },
  );
}).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer)));
