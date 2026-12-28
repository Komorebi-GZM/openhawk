import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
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

let counter = 0;
const event = (
  name: string,
  properties: Record<string, unknown> = {},
  timestamp = "2026-12-07T12:00:00.000Z",
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId: "user-1",
    properties,
    timestamp,
    receivedAt: timestamp,
  };
};

const identify = (
  type: string,
  key: string,
  set: Record<string, unknown>,
  timestamp?: string,
): IngestEvent =>
  event(
    "$groupidentify",
    { $group_type: type, $group_key: key, $group_set: set },
    timestamp,
  );

const types = () =>
  query<{ readonly group_type: string; readonly group_type_index: number }>(
    "select group_type, group_type_index from group_type_mappings order by group_type_index",
  );

const groupsRows = () =>
  query<{
    readonly group_type_index: number;
    readonly group_key: string;
    readonly group_properties: unknown;
    readonly created_at: string;
  }>(`
    select group_type_index, group_key, group_properties,
      to_char(created_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
    from groups order by group_type_index, group_key
  `);

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, group_type_mappings, groups, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(services, { excludeTestServices: true })("groups", (it) => {
  it.effect("gives types the lowest free index, at most five", () =>
    Effect.gen(function* test() {
      yield* write([event("a", { $groups: { organization: "o1" } })]);
      yield* query(
        "insert into group_type_mappings (project_id, group_type_index, group_type, created_at) values (1, 2, 'manual', now())",
      );
      yield* write([
        event("b", {
          $groups: { organization: "o1", project: "p1", team: "t1" },
        }),
        event("c", { $groups: { site: "s1", sixth: "x" } }),
      ]);
      expect(yield* types()).toEqual([
        { group_type: "organization", group_type_index: 0 },
        { group_type: "project", group_type_index: 1 },
        { group_type: "manual", group_type_index: 2 },
        { group_type: "team", group_type_index: 3 },
        { group_type: "site", group_type_index: 4 },
      ]);
    }),
  );

  it.effect(
    "retains raw group membership and projects stable type indices",
    () =>
      Effect.gen(function* test() {
        yield* write([
          event("a", { $groups: { organization: "o1" } }),
          event("b", { $groups: { project: "p1", organization: "o2" } }),
        ]);
        expect(sentRows.map((row) => sentProperties(row.properties))).toEqual([
          { $groups: { organization: "o1" } },
          { $groups: { project: "p1", organization: "o2" } },
        ]);
        expect(yield* types()).toEqual([
          { group_type: "organization", group_type_index: 0 },
          { group_type: "project", group_type_index: 1 },
        ]);
      }),
  );

  it.effect("merges $group_set within and across batches", () =>
    Effect.gen(function* test() {
      yield* write([
        identify("organization", "o1", { name: "Acme", plan: "free" }),
        identify("organization", "o1", { plan: "pro" }),
      ]);
      yield* write([
        identify(
          "organization",
          "o1",
          { seats: 3 },
          "2026-12-06T09:00:00.000Z",
        ),
        identify("organization", "o2", {}),
      ]);
      expect(yield* groupsRows()).toEqual([
        {
          group_type_index: 0,
          group_key: "o1",
          group_properties: { name: "Acme", plan: "pro", seats: 3 },
          created_at: "2026-12-06T09:00:00.000Z",
        },
        {
          group_type_index: 0,
          group_key: "o2",
          group_properties: {},
          created_at: "2026-12-07T12:00:00.000Z",
        },
      ]);
    }),
  );

  it.effect("stores no group of a type past the fifth", () =>
    Effect.gen(function* test() {
      yield* write([
        event("a", {
          $groups: { t0: "x", t1: "x", t2: "x", t3: "x", t4: "x" },
        }),
      ]);
      yield* write([identify("t5", "k", { name: "N" })]);
      expect(yield* groupsRows()).toEqual([]);
      expect(yield* types()).toHaveLength(5);
    }),
  );

  it.effect("projects an event whose group key is long, and its type", () =>
    Effect.gen(function* test() {
      const $groups = { organization: "k".repeat(5000) };
      const batch = [event("a", { $groups, $set: { plan: "pro" } })];
      yield* write(batch);
      yield* write(batch);
      expect(sentProperties(sentRows[0]?.properties)).toMatchObject({
        $groups,
      });
      expect(yield* types()).toEqual([
        { group_type: "organization", group_type_index: 0 },
      ]);
      expect(yield* groupsRows()).toEqual([]);
      expect(
        yield* query("select properties->>'plan' as plan from persons"),
      ).toEqual([{ plan: "pro" }]);
      expect(
        yield* query("select event, count::int from event_counts"),
      ).toEqual([{ event: "a", count: 1 }]);
    }),
  );

  it.effect("gives the same result when a batch is retried", () =>
    Effect.gen(function* test() {
      const batch = [
        identify("organization", "o1", { name: "Acme" }),
        event("a", { $groups: { organization: "o1", project: "p1" } }),
      ];
      yield* write(batch);
      const before = yield* groupsRows();
      const version = "select xmin::text as xmin from groups";
      const written = yield* query(version);
      yield* write(batch);
      expect(yield* groupsRows()).toEqual(before);
      expect(yield* query(version)).toEqual(written);
      expect(yield* types()).toHaveLength(2);
    }),
  );

  it.effect(
    "ignores a retried $groupidentify that a later one has overtaken",
    () =>
      Effect.gen(function* test() {
        const old = identify("organization", "o1", { plan: "free" });
        yield* write([old]);
        yield* write([identify("organization", "o1", { plan: "paid" })]);
        yield* write([old]);
        expect(
          (yield* groupsRows()).map((row) => row.group_properties),
        ).toEqual([{ plan: "paid" }]);
      }),
  );
});
