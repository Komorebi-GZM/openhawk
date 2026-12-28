import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  ProjectedStream,
  resetSentRows,
  sentRows,
} from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";

const replays = bucketReplayStore(memoryBucket());
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_retry_dupes";
const HOUR = 3_600_000;

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const write = (batch: readonly IngestEvent[], replay = false) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, { replay }));

const call = (path: string, init: { method?: "POST"; body?: unknown } = {}) =>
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
      hawkqlSyntax,
    ),
    ({ status, body }) => {
      expect(status, path).toBe(200);
      return body;
    },
  );

const uuidOf = (index: number) =>
  `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`;

const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR);

const plain = (
  index: number,
  event: string,
  distinctId: string,
): IngestEvent => ({
  token: "phc_test",
  uuid: uuidOf(index),
  event,
  distinctId,
  properties: { $current_url: `https://shop.test/${index}` },
  timestamp: at(1).toISOString(),
  receivedAt: at(1).toISOString(),
});

const exception = (index: number): IngestEvent => ({
  token: "phc_test",
  uuid: uuidOf(index),
  event: "$exception",
  distinctId: "ana",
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
              function: "load",
              in_app: true,
            },
          ],
        },
      },
    ],
  },
  timestamp: at(1).toISOString(),
  receivedAt: at(1).toISOString(),
});

const snapshot = (index: number): IngestEvent => ({
  token: "phc_test",
  uuid: uuidOf(index),
  event: "$snapshot",
  distinctId: "ana",
  properties: {
    $session_id: "s-retry",
    $window_id: "w1",
    $snapshot_data: [
      { type: 3, timestamp: at(1).getTime() },
      { type: 3, timestamp: at(1).getTime() + 500 },
    ],
  },
  timestamp: at(1).toISOString(),
  receivedAt: at(1).toISOString(),
});

const retried = (events: readonly IngestEvent[]) =>
  events.map((event) => ({
    ...event,
    receivedAt: new Date(Date.parse(event.receivedAt) + 4000).toISOString(),
  }));

const EVENTS = [
  plain(1, "$pageview", "ana"),
  plain(2, "$pageview", "bob"),
  plain(3, "signup", "ana"),
  exception(4),
];
const DISTINCT = EVENTS.length;

const Listing = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const Counts = Schema.Struct({
  results: Schema.Array(Schema.Struct({ aggregated_value: Schema.Finite })),
});
const TOTAL = {
  method: "POST",
  body: {
    query: {
      kind: "TrendsQuery",
      series: [{ kind: "EventsNode", event: null }],
      dateRange: { date_from: "-7d" },
      interval: "day",
      modifiers: { convertToProjectTimezone: false },
      trendsFilter: { display: "BoldNumber" },
    },
  },
} as const;
const Sql = Schema.Struct({
  columns: Schema.Array(Schema.String),
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});
const Issues = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      aggregations: Schema.Struct({ occurrences: Schema.Finite }),
    }),
  ),
});
const Sources = Schema.Struct({ sources: Schema.Array(Schema.Unknown) });

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, event_counts, person_distinct_ids, persons, session_recordings, api_keys, error_issues, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days, settings) values ('phc_test', 'test', 36500, jsonb_build_object('session_recording_opt_in', true))",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
    yield* write(EVENTS);
    yield* write(retried(EVENTS));
    yield* write([snapshot(5)], true);
    yield* write(retried([snapshot(5)]), true);
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "a retried capture whose first send landed",
  (it) => {
    it.effect("is in the lake twice (the premise)", () =>
      Effect.sync(() => {
        const events = sentRows.filter((row) => row.kind === "event");
        expect(events).toHaveLength(2 * DISTINCT);
        expect(
          new Set(events.map((row) => `${row.uuid} ${row.event}`)).size,
        ).toBe(DISTINCT);
      }),
    );

    it.effect("is listed once by the events API", () =>
      Effect.gen(function* test() {
        const { results } = Schema.decodeUnknownSync(Listing)(
          yield* call("/events/"),
        );
        expect(results.map(({ id }) => id).toSorted()).toEqual(
          EVENTS.map(({ uuid }) => uuid).toSorted(),
        );
      }),
    );

    it.effect(
      "is counted once by SQL (HawkQL over the scoped events CTE)",
      () =>
        Effect.gen(function* test() {
          const total = Schema.decodeUnknownSync(Sql)(
            yield* call("/query/", {
              method: "POST",
              body: {
                query: {
                  kind: "HogQLQuery",
                  query: "select count() from events",
                },
              },
            }),
          );
          expect(total.results).toEqual([[DISTINCT]]);
          const trend = Schema.decodeUnknownSync(Sql)(
            yield* call("/query/", {
              method: "POST",
              body: {
                query: {
                  kind: "HogQLQuery",
                  query:
                    "select event, count() as c, count(distinct distinct_id) as users from events group by event order by event",
                },
              },
            }),
          );
          expect(trend.results).toEqual([
            ["$exception", 1, 1],
            ["$pageview", 2, 2],
            ["signup", 1, 1],
          ]);
        }),
    );

    it.effect("is counted once by TrendsQuery, folded and scoped", () =>
      Effect.gen(function* test() {
        const folded = Schema.decodeUnknownSync(Counts)(
          yield* call("/query/", TOTAL),
        );
        expect(folded.results).toEqual([{ aggregated_value: DISTINCT }]);
        const rows = yield* query<{ total: string }>(
          "select sum(count)::text as total from event_counts where project_id = 1",
        );
        expect(rows[0]?.total).toBe(String(DISTINCT));
        yield* query(
          `insert into basin_retention (project_id, expired_before) values (1, '${at(2).toISOString()}')`,
        );
        const scoped = Schema.decodeUnknownSync(Counts)(
          yield* call("/query/", TOTAL),
        );
        expect(scoped.results).toEqual([{ aggregated_value: DISTINCT }]);
      }),
    );

    it.effect("is one issue occurrence", () =>
      Effect.gen(function* test() {
        const { results } = Schema.decodeUnknownSync(Issues)(
          yield* call("/error_tracking/query/issues/", {
            method: "POST",
            body: {},
          }),
        );
        expect(
          results.map(({ aggregations }) => aggregations.occurrences),
        ).toEqual([1]);
      }),
    );

    it.effect("is one recording block", () =>
      Effect.gen(function* test() {
        const blocks = yield* query<{ blocks: string }>(
          "select count(*)::text as blocks from session_recording_blocks where session_id = 's-retry'",
        );
        expect(blocks[0]).toEqual({ blocks: "1" });
        const { sources } = Schema.decodeUnknownSync(Sources)(
          yield* call("/session_recordings/s-retry/snapshots"),
        );
        expect(sources).toHaveLength(1);
      }),
    );
  },
);
