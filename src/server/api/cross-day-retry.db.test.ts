import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream, resetSentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";

const replays = bucketReplayStore(memoryBucket());
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);
const KEY = "phx_cross_day";
const DAY = 86_400_000;

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));
const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) =>
    sink.write(batch, { replay: false }),
  ).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer)));
const Sql = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});
const sqlCount = (text: string) =>
  Effect.map(
    withIssueArchive(
      app.call(
        "/api/projects/1/query/",
        {
          method: "POST",
          headers: { authorization: `Bearer ${KEY}` },
          body: JSON.stringify({ query: { kind: "HogQLQuery", query: text } }),
        },
        { database: adminLayer, replays },
      ),
      hawkqlSyntax,
    ),
    ({ status, body }) => {
      expect(status, text).toBe(200);
      return Number(Schema.decodeUnknownSync(Sql)(body).results[0]?.[0]);
    },
  );

const midnight = Date.now() - (Date.now() % DAY) - DAY;
const iso = (ms: number) => new Date(ms).toISOString();
const copy = (timestamp: number, receivedAt: number): IngestEvent => ({
  token: "phc_test",
  uuid: "0193f6d2-7c1e-7000-8000-00000000c0de",
  event: "$pageview",
  distinctId: "ana",
  properties: { $current_url: "https://shop.test/" },
  timestamp: iso(timestamp),
  receivedAt: iso(receivedAt),
});
const day = (from: number) =>
  `select count() from events where timestamp >= '${iso(from)}' and timestamp < '${iso(from + DAY)}'`;
const BEFORE = day(midnight - DAY);
const AFTER = day(midnight);
const ALL = "select count() from events";

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, event_counts, person_distinct_ids, persons, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })(
  "a retry across midnight (23:59:50, then 00:00:05)",
  (it) => {
    it.effect(
      "a retry received tomorrow with the original timestamp counts once",
      () =>
        Effect.gen(function* test() {
          yield* write([copy(midnight - 10_000, midnight - 9000)]);
          yield* write([copy(midnight - 10_000, midnight + 6000)]);
          expect([
            yield* sqlCount(BEFORE),
            yield* sqlCount(AFTER),
            yield* sqlCount(ALL),
          ]).toEqual([1, 0, 1]);
        }),
    );

    it.effect("counts once per UTC event date", () =>
      Effect.gen(function* test() {
        yield* write([copy(midnight - 10_000, midnight - 9000)]);
        yield* write([copy(midnight + 5000, midnight + 6000)]);
        expect([
          yield* sqlCount(BEFORE),
          yield* sqlCount(AFTER),
          yield* sqlCount(ALL),
        ]).toEqual([1, 1, 2]);
      }),
    );

    it.effect(
      "hides an erased original's first retry after both receipt slots have expired, even under another identity",
      () =>
        Effect.gen(function* test() {
          yield* write([copy(midnight - 10_000, midnight - 9000)]);
          for (let slot = 0; slot < 2; slot += 1) {
            yield* query(
              "update basin_receipt_window set rotated_at = now() - interval '8 days'",
            );
            expect(
              yield* query("select openhawk_rotate_receipts(false) as rotated"),
            ).toEqual([{ rotated: true }]);
          }
          yield* query(
            "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'ana', now())",
          );
          yield* write([
            {
              ...copy(midnight + 5000, Date.now() + 1000),
              distinctId: "renamed",
            },
          ]);
          expect(
            yield* query(
              "select count(*)::int as total from basin_hidden_receipts",
            ),
          ).toEqual([{ total: 0 }]);
          expect(yield* sqlCount(AFTER)).toBe(0);
          expect(yield* sqlCount(ALL)).toBe(0);
        }),
    );

    it.effect(
      "keeps independent cross-day counts with more than 500 markers and an unrelated erasure",
      () =>
        Effect.gen(function* test() {
          yield* query(
            "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'unrelated', now())",
          );
          yield* query(
            "insert into basin_hidden_receipts (project_id, uuid, event, hide_after) select 1, gen_random_uuid(), 'other', now() from generate_series(1, 1001)",
          );
          yield* query(
            "insert into projects(token,name) values ('phc_other','other')",
          );
          yield* query(
            "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (2, 'ana', now())",
          );
          yield* write([copy(midnight - 10_000, midnight - 9000)]);
          yield* write([copy(midnight + 5000, midnight + 6000)]);
          expect(yield* sqlCount(ALL)).toBe(2);
          expect(yield* sqlCount(AFTER)).toBe(1);
        }),
    );

    it.effect("after the first copy's distinct_id is erased", () =>
      Effect.gen(function* test() {
        yield* write([copy(midnight - 10_000, midnight - 9000)]);
        yield* query(
          "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'ana', now())",
        );
        yield* write([copy(midnight + 5000, Date.now() + 1000)]);
        expect([
          yield* sqlCount(BEFORE),
          yield* sqlCount(AFTER),
          yield* sqlCount(ALL),
        ]).toEqual([0, 0, 0]);
      }),
    );
    it.effect(
      "after an erasure, when the retry is folded before its original",
      () =>
        Effect.gen(function* test() {
          yield* query(
            "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'ana', now())",
          );
          yield* write([copy(midnight + 5000, Date.now() + 1000)]);
          yield* write([copy(midnight - 10_000, midnight - 9000)]);
          expect([
            yield* sqlCount(BEFORE),
            yield* sqlCount(AFTER),
            yield* sqlCount(ALL),
          ]).toEqual([0, 0, 0]);
        }),
    );
  },
);
