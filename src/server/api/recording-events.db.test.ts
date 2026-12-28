import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";

const replays = bucketReplayStore(memoryBucket());
const KEY = "phx_recording_events_key";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const decodeListing = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
);

const archive: StreamRecord[] = [];
const send = (params: string) =>
  Effect.provideService(
    app.call(
      `/api/projects/1/session_recordings/?${params}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer, replays },
    ),
    EventQuery,
    archiveQuery(issueArchive(archive)),
  );

const idsOf = (params: string) =>
  Effect.map(send(params), ({ status, body }) => {
    expect(status, params).toBe(200);
    return decodeListing(body).results.map((each) => each.id);
  });

const named = (...names: readonly (string | null)[]) =>
  encodeURIComponent(
    JSON.stringify(names.map((id) => ({ id, type: "events", name: id }))),
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query("insert into projects (token, name) values ('phc_ev', 'one')");
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}')`,
    );
    for (const [session, hoursAgo] of [
      ["viewed", 1],
      ["signed-up", 2],
      ["quiet", 3],
    ] as const) {
      yield* query(
        `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
          values (1, '${session}', 'user', now() - interval '${hoursAgo} hours', now() - interval '${hoursAgo} hours', now())`,
      );
    }
    archive.length = 0;
    for (const [session, event] of [
      ["viewed", "$pageview"],
      ["signed-up", "$pageview"],
      ["signed-up", "signup"],
      ["elsewhere", "signup"],
    ] as const) {
      archive.push({
        kind: "event",
        project_id: 1,
        uuid: crypto.randomUUID(),
        event,
        distinct_id: "user",
        properties: "{}",
        timestamp: new Date(Date.now() - 3_600_000).toISOString(),
        received_at: new Date().toISOString(),
        session_id: session,
        request_index: 0,
      });
    }
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "recordings filtered by event name",
  (it) => {
    it.effect(
      "lists recordings whose session has every event, or any with operand OR, as PostHog does",
      () =>
        Effect.gen(function* test() {
          expect(yield* idsOf(`events=${named("$pageview")}`)).toEqual([
            "viewed",
            "signed-up",
          ]);
          expect(
            yield* idsOf(`events=${named("$pageview", "signup")}`),
          ).toEqual(["signed-up"]);
          expect(
            yield* idsOf(`events=${named("$pageview", "signup")}&operand=OR`),
          ).toEqual(["viewed", "signed-up"]);
          expect(yield* idsOf(`events=${named(null)}`)).toEqual([
            "viewed",
            "signed-up",
          ]);
          expect(yield* idsOf(`events=${named("nope")}`)).toEqual([]);
          expect(yield* idsOf("events=%5B%5D")).toEqual([
            "viewed",
            "signed-up",
            "quiet",
          ]);
        }),
    );

    it.effect(
      "lists recordings that match an event or a property with operand OR",
      () =>
        Effect.gen(function* test() {
          yield* query(
            "update session_recordings set distinct_id = 'silent' where session_id = 'quiet'",
          );
          const silent = `properties=${encodeURIComponent(
            JSON.stringify([
              { type: "person", key: "distinct_id", value: "silent" },
            ]),
          )}`;
          const either = (...names: readonly (string | null)[]) =>
            idsOf(`events=${named(...names)}&${silent}&operand=OR`);
          expect(yield* either("signup")).toEqual(["signed-up", "quiet"]);
          expect(yield* either("nope")).toEqual(["quiet"]);
          expect(yield* either(null)).toEqual(["viewed", "signed-up", "quiet"]);
          expect(yield* idsOf(`events=${named("signup")}&${silent}`)).toEqual(
            [],
          );
        }),
    );

    it.effect(
      "refuses an event filter on properties, and an operand that isn't AND or OR",
      () =>
        Effect.gen(function* test() {
          const withProperties = encodeURIComponent(
            JSON.stringify([
              {
                id: "$pageview",
                type: "events",
                properties: [{ key: "$browser", value: "Chrome" }],
              },
            ]),
          );
          for (const bad of [
            `events=${withProperties}`,
            "events=nope",
            "operand=or",
          ]) {
            expect((yield* send(bad)).status, bad).toBe(400);
          }
        }),
    );
  },
);
