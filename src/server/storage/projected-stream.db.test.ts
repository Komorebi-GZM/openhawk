import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  ProjectedStream,
  sentRows,
  sentProperties,
  resetSentRows,
} from "../testing/projected-stream.ts";
import { gunzipText } from "./gzip.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";

const bucket = memoryBucket();
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(
    Layer.merge(
      adminLayer,
      Layer.succeed(ReplayStore, bucketReplayStore(bucket)),
    ),
  ),
);
const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

const record = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, { replay: true }));

let counter = 0;
const event = (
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

const frame = (session: string, timestamp: number) =>
  event("$snapshot", "u1", {
    $session_id: session,
    $snapshot_data: { type: 3, timestamp },
  });

const storedText = (key: string) => {
  const value = bucket.objects.get(key);
  return value instanceof Uint8Array
    ? gunzipText(value)
    : Effect.succeed(value);
};

const leaked = (properties: Record<string, unknown> | undefined) =>
  Object.keys(properties ?? {}).filter(
    (key) => key === "$ip" || key.includes("geoip"),
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    bucket.objects.clear();
    bucket.control.failing = false;
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, settings) values ('phc_test', 'test', jsonb_build_object('session_recording_opt_in', true))",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.mergeAll(sinkLayer, adminLayer, app.testApp), {
  excludeTestServices: true,
})("ProjectedStream", (it) => {
  it.effect("claims one receipt per event when a batch is written twice", () =>
    Effect.gen(function* test() {
      const batch = [event("$pageview", "u1"), event("signup", "u1")];
      yield* write(batch);
      yield* write(batch);
      const rows = yield* query<{ count: number }>(
        "select count(*)::int as count from basin_receipts",
      );
      expect(rows[0]?.count).toBe(2);
    }),
  );

  it.effect(
    "refuses invalid JSON text without partially publishing the batch",
    () =>
      Effect.gen(function* () {
        for (const bad of [{ "a\u0000b": "c\u0000d" }, { half: "x\uD83D" }]) {
          const failed = yield* Effect.flip(
            write([event("ok", "u1"), event("nul", "u1", bad)]),
          );
          expect(failed.cause).toMatchObject({ status: 400 });
        }
        expect(sentRows).toEqual([]);
        yield* write([event("escaped", "u1", { path: String.raw`\u0000` })]);
        expect(sentRows[0]?.properties).toEqual(
          JSON.stringify({ path: String.raw`\u0000` }),
        );
      }),
  );
  it.effect(
    "invalid names or ids do not create a profile under a repaired key",
    () =>
      Effect.gen(function* () {
        for (const bad of [
          event("sign\u0000up", "u1"),
          event("half\uD83D", "u2"),
          event("plain", "u\u00003"),
        ]) {
          expect((yield* Effect.flip(write([bad]))).cause).toMatchObject({
            status: 400,
          });
        }
        expect(yield* query("select id from persons")).toEqual([]);
      }),
  );

  it.effect("drops events for unknown tokens", () =>
    Effect.gen(function* test() {
      yield* write([{ ...event("x", "u1"), token: "phc_other" }]);
      const rows = yield* query<{ count: number }>(
        "select count(*)::int as count from basin_receipts",
      );
      expect(rows[0]?.count).toBe(0);
    }),
  );

  it.effect("gives each distinct id one person", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "u1"), event("b", "u1"), event("c", "u2")]);
      yield* write([event("d", "u1")]);
      const rows = yield* query<{ count: number }>(
        "select count(*)::int as count from persons",
      );
      expect(rows[0]?.count).toBe(2);
    }),
  );

  it.effect("makes no person for $process_person_profile false", () =>
    Effect.gen(function* test() {
      yield* write([
        event("$exception", "anon-err", { $process_person_profile: false }),
      ]);
      const persons = yield* query<{ count: number }>(
        "select count(*)::int as count from persons",
      );
      const events = yield* query<{ count: number }>(
        "select count(*)::int as count from basin_receipts",
      );
      expect(persons[0]?.count).toBe(0);
      expect(events[0]?.count).toBe(1);
    }),
  );

  it.effect("merges the anonymous person on $identify", () =>
    Effect.gen(function* test() {
      yield* write([event("$pageview", "anon-1")]);
      yield* write([event("$pageview", "user-1")]);
      yield* write([
        event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
      ]);
      const persons = yield* query<{ count: number }>(
        "select count(*)::int as count from persons",
      );
      const links = yield* query<{ count: number }>(
        "select count(distinct person_id)::int as count from person_distinct_ids",
      );
      expect(persons[0]?.count).toBe(1);
      expect(links[0]?.count).toBe(1);
    }),
  );

  it.effect("links a fresh anonymous id to the identified person", () =>
    Effect.gen(function* test() {
      yield* write([
        event("$identify", "user-2", { $anon_distinct_id: "anon-2" }),
      ]);
      const links = yield* query<{ count: number }>(
        "select count(distinct person_id)::int as count from person_distinct_ids",
      );
      expect(links[0]?.count).toBe(1);
    }),
  );

  it.effect(
    "keeps snapshots out of events and counts them per session, once",
    () =>
      Effect.gen(function* test() {
        const data = {
          $session_id: "s1",
          $snapshot_data: [{ timestamp: 1 }],
        };
        const retried = [event("$snapshot", "u1", data)];
        yield* record([
          event("$snapshot", "u1", data),
          event("$snapshot", "u1", data),
        ]);
        yield* record(retried);
        yield* record(retried);
        const events = yield* query<{ count: number }>(
          "select count(*)::int as count from basin_receipts",
        );
        const sessions = yield* query<{ blocks: number }>(
          "select count(*)::int as blocks from session_recordings join session_recording_blocks using (project_id, session_id)",
        );
        expect(events[0]?.count).toBe(0);
        expect(sessions).toEqual([{ blocks: 2 }]);
      }),
  );

  it.effect(
    "stores snapshot data in R2, one object per session and request",
    () =>
      Effect.gen(function* test() {
        yield* record([
          event("$snapshot", "u1", {
            $session_id: "s1",
            $window_id: "w1",
            $snapshot_data: [
              { type: 3, timestamp: 1_765_000_002_000 },
              { type: 2, timestamp: 1_765_000_001_000 },
            ],
          }),
          frame("s1", 1_765_000_003_000),
          frame("s2", 1_765_000_001_000),
        ]);
        yield* record([frame("s1", 1_765_000_004_000)]);
        const blocks = yield* query<{ key: string; session: string }>(
          "select object_key as key, session_id as session from session_recording_blocks order by session_id, start_time",
        );
        expect(new Set(blocks.map(({ key }) => key))).toEqual(
          new Set(bucket.objects.keys()),
        );
        const texts = yield* Effect.forEach(blocks, ({ key }) =>
          storedText(key),
        );
        expect(blocks.map(({ session }, at) => [session, texts[at]])).toEqual([
          [
            "s1",
            '["w1",{"type":2,"timestamp":1765000001000}]\n["w1",{"type":3,"timestamp":1765000002000}]\n["s1",{"type":3,"timestamp":1765000003000}]\n',
          ],
          ["s1", '["s1",{"type":3,"timestamp":1765000004000}]\n'],
          ["s2", '["s2",{"type":3,"timestamp":1765000001000}]\n'],
        ]);
      }),
  );

  it.effect(
    "keeps compressed bytes intact and rejects malformed block metadata",
    () =>
      Effect.gen(function* test() {
        const data = "\u001F\u008B\u0008\u0000\u0000\uD83D";
        yield* record([
          event("$snapshot", "u1", {
            $session_id: "s1",
            $snapshot_source: "web",
            $lib: "js",
            $snapshot_data: [{ type: 2, data, timestamp: 1_765_000_001_000 }],
          }),
        ]);
        yield* Effect.flip(
          record([
            event("$snapshot", "u1", {
              $session_id: "s2",
              $snapshot_source: "web\u0000",
              $lib: "js\uD83D",
              $snapshot_data: [{ type: 2, data, timestamp: 1_765_000_001_000 }],
            }),
          ]),
        );
        const [value] = [...bucket.objects.values()];
        const text =
          value === undefined || typeof value === "string"
            ? value
            : yield* gunzipText(value);
        expect(text).toBe(
          `${JSON.stringify(["s1", { type: 2, data, timestamp: 1_765_000_001_000 }])}\n`,
        );
        expect(
          yield* query(
            "select snapshot_source as source, snapshot_library as library from session_recording_blocks",
          ),
        ).toEqual([{ source: "web", library: "js" }]);
      }),
  );

  it.effect("overwrites the same object when a request is retried later", () =>
    Effect.gen(function* test() {
      const sent = event("$snapshot", "u1", {
        $session_id: "s1",
        $snapshot_data: [{ type: 3, timestamp: 1_765_000_000_000 }],
      });
      yield* record([sent]);
      yield* record([{ ...sent, timestamp: "2026-12-07T12:09:00.000Z" }]);
      expect(bucket.objects.size).toBe(1);
    }),
  );

  it.effect(
    "stores the client's address and location; a project that anonymizes IPs keeps only the location, as PostHog does",
    () =>
      Effect.gen(function* test() {
        yield* query(
          "insert into projects (token, name, anonymize_ips) values ('phc_private', 'private', true)",
        );
        const origin = {
          ip: "203.0.113.7",
          geo: { country_code: "GB", city_name: "London" },
        };
        yield* write([
          { ...event("a", "open", { $set: {} }), origin },
          {
            ...event("a", "closed", { $set: {}, $ip: "198.51.100.1" }),
            token: "phc_private",
            origin,
          },
          {
            ...event("a", "hidden", { $set: {} }),
            token: "phc_private",
            origin,
          },
        ]);
        const people = yield* query<{
          distinct_id: string;
          person: Record<string, unknown>;
        }>(
          "select distinct_id,properties as person from persons join person_distinct_ids on person_id=id order by distinct_id",
        );
        const stored = people.map((person) => ({
          distinct_id: person.distinct_id,
          person: person.person,
          event: sentProperties(
            sentRows.find((row) => row.distinct_id === person.distinct_id)
              ?.properties ?? "null",
          ),
        }));
        expect(stored.map((row) => row.distinct_id)).toEqual([
          "closed",
          "hidden",
          "open",
        ]);
        const [closed, hidden, open] = stored;
        expect(open?.event).toMatchObject({
          $ip: "203.0.113.7",
          $geoip_country_code: "GB",
          $geoip_city_name: "London",
        });
        expect(open?.person).toMatchObject({
          $geoip_country_code: "GB",
          $geoip_postal_code: null,
          $initial_geoip_city_name: "London",
        });
        expect(leaked(closed?.event)).toEqual([]);
        expect(leaked(closed?.person)).toEqual([]);
        expect(hidden?.event).not.toHaveProperty("$ip");
        expect(hidden?.event).toMatchObject({ $geoip_city_name: "London" });
        expect(hidden?.person).toMatchObject({
          $geoip_country_code: "GB",
          $initial_geoip_city_name: "London",
        });
      }),
  );

  it.effect("writes no rows when R2 fails, and capture answers 503", () =>
    Effect.gen(function* test() {
      bucket.control.failing = true;
      const body = JSON.stringify([
        {
          event: "$snapshot",
          properties: {
            token: "phc_test",
            distinct_id: "u1",
            $session_id: "s1",
            $snapshot_data: [{ type: 3, timestamp: 1 }],
          },
        },
      ]);
      const response = yield* app.call(
        "/s/",
        { method: "POST", body },
        { database: adminLayer, replays: bucketReplayStore(bucket) },
      );
      expect(response.status).toBe(503);
      const sessions = yield* query<{ count: number }>(
        "select count(*)::int as count from session_recordings",
      );
      expect(sessions[0]?.count).toBe(0);
    }),
  );
});
