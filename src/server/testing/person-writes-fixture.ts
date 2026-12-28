import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Schema } from "effect";
import { SecureRandom } from "effect/crypto";

import { checkCapture } from "../ingest/capture-check.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { normalize } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "./admin-database.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { ProjectedStream, resetSentRows } from "./projected-stream.ts";

export const services = Layer.merge(
  ProjectedStream.pipe(
    Layer.provide(WebCryptoLayer),
    Layer.provide(
      Layer.merge(
        adminLayer,
        Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
      ),
    ),
  ),
  adminLayer,
);

export const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

export const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

export const NOON = "2026-12-07T12:00:00.000Z";

export const captured = (payload: unknown) =>
  checkCapture(payload).pipe(
    Effect.flatMap((checked) => normalize(checked, new Date(NOON))),
    Effect.provide(SecureRandom.layerWebCrypto),
  );

let counter = 0;
export const event = (
  name: string,
  distinctId: string,
  properties: Record<string, unknown> = {},
  timestamp = NOON,
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId,
    properties,
    timestamp,
    receivedAt: timestamp,
  };
};

const Person = Schema.Struct({
  properties: Schema.Record(Schema.String, Schema.Unknown),
  is_identified: Schema.Boolean,
  created_at: Schema.String,
  last_seen_at: Schema.NullOr(Schema.String),
});

export const personOf = (distinctId: string) =>
  Effect.gen(function* readPerson() {
    const rows = yield* query(`
    select p.properties, p.is_identified,
      to_char(p.created_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
      to_char(p.last_seen_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as last_seen_at
    from persons p
    join person_distinct_ids d on d.person_id = p.id
    where d.distinct_id = '${distinctId}'
  `);
    const persons = yield* Schema.decodeUnknownEffect(Schema.Array(Person))(
      rows,
    );
    return persons.at(0);
  });

export const propertiesOf = (distinctId: string) =>
  Effect.map(personOf(distinctId), (person) =>
    Object.fromEntries(
      Object.entries(person?.properties ?? {}).filter(
        ([key]) => key !== "$creator_event_uuid",
      ),
    ),
  );

export const idsOf = (distinctId: string) =>
  Effect.map(
    query<{ readonly distinct_id: string }>(`
    select d.distinct_id from person_distinct_ids d
    where d.person_id = (
      select person_id from person_distinct_ids where distinct_id = '${distinctId}'
    )
    order by d.distinct_id
  `),
    (rows) => rows.map((row) => row.distinct_id),
  );

export const personCount = Effect.map(
  query<{ readonly count: number }>(
    "select count(*)::int as count from persons",
  ),
  (rows) => rows.at(0)?.count ?? -1,
);

export const resetPeople = () =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
  }).pipe(Effect.provide(adminLayer));
