import { assert } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { Sql } from "../../db/pg.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream, sentRows } from "../testing/projected-stream.ts";

const replays = bucketReplayStore(memoryBucket());
export const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

export const KEY = "phx_test_key";

export const query = <Row extends object>(text: string) =>
  Effect.flatMap(Sql, (sql) => sql.unsafe<Row>(text));

export const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

let counter = 0;
export const exception = (
  fn: string,
  message = "boom",
  timestamp = "2026-12-07T12:00:00Z",
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: "$exception",
    distinctId: "user-1",
    properties: {
      $exception_list: [
        {
          type: "TypeError",
          value: message,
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
        },
      ],
    },
    timestamp,
    receivedAt: timestamp,
  };
};

interface CallInit {
  readonly method?: Sent["method"];
  readonly body?: unknown;
}

const lakeReads: string[] = [];
const recordRead = (text: string) => {
  lakeReads.push(text);
  return text;
};

const callProject = (path: string, init: CallInit = {}) =>
  Effect.map(
    withIssueArchive(
      app.call(
        `/api/projects/1${path}`,
        {
          ...(init.method === undefined ? {} : { method: init.method }),
          headers: { authorization: `Bearer ${KEY}` },
          ...(init.body === undefined
            ? {}
            : { body: JSON.stringify(init.body) }),
        },
        { database: adminLayer, replays },
      ),
      recordRead,
    ),
    ({ status, body }) => ({ status, body }),
  );

const recorded = (path: string, init?: CallInit) =>
  Effect.gen(function* recordReads() {
    lakeReads.splice(0);
    const page = yield* callProject(path, init);
    return { ...page, reads: [...lakeReads] };
  });

export const call = (path: string, init?: CallInit) =>
  recorded(`/error_tracking/issues${path}`, init);

const SINCE = "2026-12-01";

export const queryIssues = (asked: Readonly<Record<string, unknown>> = {}) =>
  recorded("/error_tracking/query/issues/", {
    method: "POST",
    body: {
      status: "all",
      orderBy: "last_seen",
      dateRange: { date_from: SINCE },
      limit: 100,
      ...asked,
    },
  });

export const queryIssue = (
  issueId: string,
  asked: Readonly<Record<string, unknown>> = {},
) =>
  recorded("/error_tracking/query/issue/", {
    method: "POST",
    body: { issueId, dateRange: { date_from: SINCE }, ...asked },
  });

interface EventsAsked {
  readonly after?: string;
  readonly before?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly where?: readonly string[];
}

const EventPage = Schema.Struct({
  hasMore: Schema.Boolean,
  results: Schema.Array(
    Schema.Tuple([
      Schema.Struct({
        timestamp: Schema.String,
        distinct_id: Schema.String,
        properties: Schema.Record(Schema.String, Schema.Unknown),
      }),
      Schema.Struct({ id: Schema.String, display_name: Schema.String }),
    ]),
  ),
});
export const decodeEvents = Schema.decodeUnknownSync(EventPage);

export const callEvents = (issueId: string, asked: EventsAsked = {}) =>
  recorded("/query/", {
    method: "POST",
    body: {
      query: {
        kind: "ErrorTrackingIssueEventsQuery",
        issueId,
        source: {
          kind: "EventsQuery",
          event: "$exception",
          select: ["*", "person_display_name"],
          where: [`issue_id = toUUID('${issueId}')`],
          after: SINCE,
          ...asked,
        },
      },
    },
  });

const Issue = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  status: Schema.String,
  first_seen: Schema.String,
  resolved_at: Schema.NullOr(Schema.String),
});
const IssueList = Schema.Struct({ results: Schema.Array(Issue) });
export const decodeList = Schema.decodeUnknownSync(IssueList);
export const decodeIssue = Schema.decodeUnknownSync(Issue);

const Found = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.NullOr(Schema.String),
      description: Schema.NullOr(Schema.String),
      status: Schema.String,
      first_seen: Schema.String,
      last_seen: Schema.String,
      aggregations: Schema.Struct({ occurrences: Schema.Finite }),
    }),
  ),
});

export const found = (body: unknown) =>
  Schema.decodeUnknownSync(Found)(body).results.map(
    ({ aggregations, ...issue }) => Object.assign(issue, aggregations),
  );

export const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? Object.entries(value).find(([key]) => key === name)?.[1]
    : undefined;

export const listIssues = (asked: Readonly<Record<string, unknown>> = {}) =>
  Effect.map(queryIssues(asked), ({ body }) => found(body));

export const onlyIssue = Effect.flatMap(listIssues(), (issues) => {
  const issue = issues.at(0);
  return issue === undefined
    ? Effect.die(new Error("no issue"))
    : Effect.succeed(issue);
});

export const seedExtraIssues = (count: number) =>
  Effect.gen(function* seed() {
    yield* write([exception("load")]);
    const sample = sentRows[0];
    assert.isDefined(sample);
    yield* query(`insert into error_issues (project_id, fingerprint, first_seen, last_seen)
          select 1, 'extra-' || n, '${sample.timestamp}', '${sample.timestamp}' from generate_series(1,${count}) n`);
    for (let index = 1; index <= count; index += 1) {
      sentRows.push({
        ...sample,
        uuid: `0193f6d2-7c1e-7000-9000-${String(index).padStart(12, "0")}`,
        fingerprint: `extra-${index}`,
      });
    }
  });
