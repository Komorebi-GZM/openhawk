import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";

import { checkCapture } from "../ingest/capture-check.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { normalize, querySentAt } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  ProjectedStream,
  sentRows,
  sentProperties,
  resetSentRows,
} from "../testing/projected-stream.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";

const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(
    Layer.merge(
      adminLayer,
      Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
    ),
  ),
);

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

const UUID = "0193f6d2-7c1e-7000-8000-000000000001";

const sent = (name: string, send: number): IngestEvent => ({
  token: "phc_test",
  uuid: UUID,
  event: name,
  distinctId: "u1",
  properties: { send },
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: `2026-12-07T12:00:0${send}.000Z`,
});

const deliver = (
  name: string,
  timestamp: string,
  clock: string,
  now: string,
  extra: Record<string, unknown> = {},
) =>
  checkCapture([
    {
      event: name,
      uuid: UUID,
      timestamp,
      properties: { token: "phc_test", distinct_id: "u1", ...extra },
    },
  ]).pipe(
    Effect.flatMap((batch) =>
      normalize(
        batch,
        new Date(now),
        querySentAt(new URLSearchParams(`_=${Date.parse(clock)}`)),
      ),
    ),
    Effect.flatMap(write),
    Effect.provide(SecureRandom.layerWebCrypto),
  );

const stored = Effect.sync(() =>
  sentRows.map((row) => ({
    event: row.event,
    send: sentProperties(row.properties)["send"],
  })),
);
const claims = query("select event from basin_receipts order by event");
beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(sinkLayer, adminLayer), { excludeTestServices: true })(
  "an event's identity, as PostHog keeps it",
  (it) => {
    it.effect("keeps two events that share a uuid but not a name", () =>
      Effect.gen(function* test() {
        yield* write([sent("first", 1)]);
        yield* write([sent("second", 2)]);
        expect(yield* stored).toEqual([
          { event: "first", send: 1 },
          { event: "second", send: 2 },
        ]);
      }),
    );

    it.effect(
      "publishes both attempts and claims the event once across requests",
      () =>
        Effect.gen(function* test() {
          yield* write([sent("signup", 1)]);
          yield* write([sent("signup", 2)]);
          expect(yield* stored).toEqual([
            { event: "signup", send: 1 },
            { event: "signup", send: 2 },
          ]);
          expect(yield* claims).toEqual([{ event: "signup" }]);
        }),
    );

    it.effect(
      "publishes both attempts and claims the event once within one batch",
      () =>
        Effect.gen(function* test() {
          yield* write([sent("signup", 1), sent("signup", 2)]);
          expect(yield* stored).toEqual([
            { event: "signup", send: 1 },
            { event: "signup", send: 2 },
          ]);
          expect(yield* claims).toEqual([{ event: "signup" }]);
          const persons = yield* query<{ count: number }>(
            "select count(*)::int as count from persons",
          );
          expect(persons[0]?.count).toBe(1);
        }),
    );

    it.effect(
      "holds the first projected receipt of a UTC day even when a retry changes clock inputs",
      () =>
        Effect.gen(function* test() {
          const first = "2026-12-07T12:00:00Z";
          const later = "2026-12-07T12:00:30Z";
          yield* deliver(
            "same",
            "2026-12-07T12:59:59Z",
            "2026-12-07T13:00:00Z",
            first,
          );
          yield* deliver(
            "same",
            "2026-12-07T12:59:59Z",
            "2026-12-07T13:00:00Z",
            later,
          );
          yield* deliver(
            "shifted",
            "2026-12-07T12:59:59Z",
            "2026-12-07T13:00:00Z",
            first,
          );
          yield* deliver(
            "shifted",
            "2026-12-07T13:00:29Z",
            "2026-12-07T13:00:30Z",
            later,
          );
          yield* deliver(
            "reclocked",
            "2026-12-07T13:00:00Z",
            "2026-12-07T13:00:00Z",
            first,
          );
          yield* deliver(
            "reclocked",
            "2026-12-07T13:00:00Z",
            "2026-12-07T13:00:30Z",
            later,
          );
          const ahead = { $ignore_sent_at: true };
          yield* deliver(
            "clamped",
            "2026-12-08T11:30:00Z",
            "2026-12-07T12:00:00Z",
            first,
            ahead,
          );
          yield* deliver(
            "clamped",
            "2026-12-08T11:30:00Z",
            "2026-12-07T13:00:00Z",
            "2026-12-07T13:00:00Z",
            ahead,
          );
          expect(sentRows).toHaveLength(8);
          expect(
            sentRows
              .filter((row) => row.event === "same")
              .map((row) => row.timestamp),
          ).toEqual(["2026-12-07T11:59:59.000Z", "2026-12-07T12:00:29.000Z"]);
          expect(
            yield* query(
              "select event,to_char(received_at at time zone 'UTC','HH24:MI:SS') as received from basin_receipts order by event, received_at",
            ),
          ).toEqual(
            [
              ["clamped", "12:00:00"],
              ["clamped", "13:00:00"],
              ["reclocked", "12:00:00"],
              ["same", "12:00:00"],
              ["shifted", "12:00:00"],
            ].map(([event, received]) => ({ event, received })),
          );
        }),
    );
    it.effect(
      "does not reapply an operation already claimed by the consumer",
      () =>
        Effect.gen(function* () {
          yield* query(
            `insert into basin_receipts(project_id,uuid,event,utc_day,received_at,slot) values(1,'${UUID}','claimed',20794,'2026-12-07T12:00:00Z',0)`,
          );
          yield* deliver(
            "claimed",
            "2026-12-07T12:59:59Z",
            "2026-12-07T13:00:00Z",
            "2026-12-07T12:00:30Z",
          );
          expect(yield* claims).toEqual([{ event: "claimed" }]);
          expect(yield* query("select id from persons")).toEqual([]);
          expect(yield* query("select count from event_counts")).toEqual([]);
        }),
    );
  },
);
