import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";

const services = Layer.merge(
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

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

const NOON = "2026-12-07T12:00:00.000Z";

let counter = 0;
const event = (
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

const personOf = (distinctId: string) =>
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

const propertiesOf = (distinctId: string) =>
  Effect.map(personOf(distinctId), (person) =>
    Object.fromEntries(
      Object.entries(person?.properties ?? {}).filter(
        ([key]) => key !== "$creator_event_uuid",
      ),
    ),
  );

const personIdOf = (distinctId: string) =>
  Effect.map(
    query<{ readonly person_id: string }>(
      `select person_id::text as person_id from person_distinct_ids where distinct_id = '${distinctId}'`,
    ),
    (rows) => rows.at(0)?.person_id,
  );

const personCount = Effect.map(
  query<{ readonly count: number }>(
    "select count(*)::int as count from persons",
  ),
  (rows) => rows.at(0)?.count ?? -1,
);

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(services, { excludeTestServices: true })("person aliases", (it) => {
  it.effect(
    "merges the alias's person into the distinct_id's person on $create_alias",
    () =>
      Effect.gen(function* test() {
        yield* write([
          event(
            "a",
            "alias-1",
            { $set: { plan: "free", source: "ads" } },
            "2026-12-06T08:00:00.000Z",
          ),
          event("b", "user-1", { $set: { plan: "pro" } }),
        ]);
        yield* write([event("$create_alias", "user-1", { alias: "alias-1" })]);
        expect(yield* personCount).toBe(1);
        const person = yield* personOf("alias-1");
        expect(person).toMatchObject({
          is_identified: true,
          created_at: "2026-12-06T08:00:00.000Z",
        });
        expect(yield* propertiesOf("alias-1")).toEqual({
          plan: "pro",
          source: "ads",
        });
        expect(yield* personOf("user-1")).toEqual(person);
      }),
  );

  it.effect("links an alias nobody has used yet to the user's person", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "user-1")]);
      yield* write([event("$create_alias", "user-1", { alias: "alias-1" })]);
      yield* write([event("b", "alias-1", { $set: { plan: "pro" } })]);
      expect(yield* personCount).toBe(1);
      expect(yield* personOf("alias-1")).toEqual(yield* personOf("user-1"));
      expect(yield* personOf("user-1")).toMatchObject({
        is_identified: true,
        properties: { plan: "pro" },
      });
    }),
  );

  it.effect(
    "refuses to alias an identified person, unless $merge_dangerously",
    () =>
      Effect.gen(function* test() {
        yield* write([
          event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
          event("$identify", "user-2", { $anon_distinct_id: "anon-2" }),
        ]);
        yield* write([event("$create_alias", "user-2", { alias: "user-1" })]);
        expect(yield* personCount).toBe(2);
        yield* write([
          event("$merge_dangerously", "user-2", { alias: "user-1" }),
        ]);
        expect(yield* personCount).toBe(1);
        expect(yield* personOf("anon-1")).toEqual(yield* personOf("anon-2"));
      }),
  );

  it.effect("never merges or identifies through an illegal distinct id", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "anonymous"), event("b", "user-1")]);
      yield* write([
        event("$create_alias", "user-1", { alias: "anonymous" }),
        event("$identify", "user-1", { $anon_distinct_id: "null" }),
        event("$create_alias", "user-1", { alias: "user-1" }),
      ]);
      expect(yield* personCount).toBe(2);
      expect(yield* personOf("user-1")).toMatchObject({
        is_identified: false,
      });
      expect(yield* personOf("null")).toBeUndefined();
    }),
  );

  it.effect(
    "adds a new distinct_id to an identified alias's person only on $merge_dangerously",
    () =>
      Effect.gen(function* test() {
        // posthog-foss e7c70865 rust/personhog-identity/src/service/merge.rs:658-715
        yield* write([
          event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
        ]);
        const before = yield* personIdOf("user-1");
        yield* write([event("$create_alias", "user-2", { alias: "user-1" })]);
        expect(yield* personCount).toBe(2);
        expect(yield* personIdOf("user-2")).not.toBe(before);
        expect(yield* personIdOf("anon-1")).toBe(before);
        yield* write([
          event("$merge_dangerously", "user-3", { alias: "user-1" }),
        ]);
        expect(yield* personCount).toBe(2);
        expect(yield* personIdOf("user-3")).toBe(before);
      }),
  );

  it.effect("adds a new distinct_id to an unidentified alias's person", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "user-1")]);
      const before = yield* personIdOf("user-1");
      yield* write([event("$create_alias", "user-2", { alias: "user-1" })]);
      expect(yield* personCount).toBe(1);
      expect(yield* personIdOf("user-2")).toBe(before);
    }),
  );

  it.effect("keeps the anonymous person when a new user identifies", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "anon-1", { $set: { plan: "free" } })]);
      const before = yield* personIdOf("anon-1");
      yield* write([
        event("$identify", "user-1", {
          $anon_distinct_id: "anon-1",
          $set: { email: "u@x.io" },
        }),
      ]);
      expect(yield* personCount).toBe(1);
      expect(yield* personIdOf("user-1")).toBe(before);
      expect(yield* personOf("user-1")).toMatchObject({
        is_identified: true,
        properties: { plan: "free", email: "u@x.io" },
      });
    }),
  );
});
