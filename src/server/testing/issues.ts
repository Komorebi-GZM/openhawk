import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { bucketReplayStore, ReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "./admin-database.ts";
import * as app from "./app.ts";
import { withIssueArchive } from "./issue-archive.ts";
import { hashedKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { ProjectedStream, resetSentRows } from "./projected-stream.ts";

const replays = bucketReplayStore(memoryBucket());

export const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_issue_test_key";

export const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

export const resetIssues = Effect.gen(function* reset() {
  resetSentRows();
  yield* query(
    "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, error_issues, projects restart identity cascade",
  );
  yield* query(
    "insert into projects (token, name) values ('phc_test', 'test')",
  );
  yield* query(
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
  );
}).pipe(Effect.provide(adminLayer));

export const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

let counter = 0;

export const exception = (
  fn: string,
  properties: Readonly<Record<string, unknown>> = {},
  exceptionFields: Readonly<Record<string, unknown>> = {},
): IngestEvent => {
  counter += 1;
  const timestamp = new Date(
    Date.UTC(2026, 11, 7, 12, 0, counter),
  ).toISOString();
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: "$exception",
    distinctId: "user-1",
    properties: {
      $exception_list: [
        {
          type: "TypeError",
          value: "boom",
          stacktrace: {
            type: "raw",
            frames: [
              {
                platform: "web:javascript",
                filename: "app.js",
                function: fn,
                in_app: true,
              },
            ],
          },
          ...exceptionFields,
        },
      ],
      ...properties,
    },
    timestamp,
    receivedAt: timestamp,
  };
};

export const callIssues = (
  path: string,
  method: "GET" | "PATCH" | "PUT" = "GET",
  body?: unknown,
) =>
  Effect.map(
    withIssueArchive(
      app.call(
        `/api/projects/1/error_tracking/issues${path}`,
        {
          method,
          headers: { authorization: `Bearer ${KEY}` },
          ...(body === undefined
            ? {}
            : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        },
        { database: adminLayer, replays },
      ),
    ),
    ({ status, body: answer }) => ({ status, body: answer }),
  );

const IssueIds = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) }),
  ),
});

export const issueId = Effect.gen(function* firstIssue() {
  const { body } = yield* callIssues("/");
  const first = (yield* Schema.decodeUnknownEffect(IssueIds)(body)).results.at(
    0,
  );
  return first === undefined
    ? yield* Effect.die(new Error("no issue"))
    : first.id;
});
