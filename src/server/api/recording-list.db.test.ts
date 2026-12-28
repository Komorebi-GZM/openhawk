import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";
import { checkLateCleanup } from "../testing/recording-retention.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_recording_list_key";
const OTHER_KEY = "phx_recording_list_other";
const PERSON = "00000000-0000-4000-8000-0000000000a1";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch, { replay: true }));

const snapshot = (sessionId: string, uuid: string): IngestEvent => ({
  token: "phc_list",
  uuid,
  event: "$snapshot",
  distinctId: "writer",
  properties: {
    $session_id: sessionId,
    $window_id: "w1",
    $snapshot_data: [{ type: 3, timestamp: Date.now() }],
  },
  timestamp: new Date().toISOString(),
  receivedAt: new Date().toISOString(),
});

const send = (path: string, method: "GET" | "DELETE" = "GET", key = KEY) =>
  Effect.map(
    app.call(
      `/api/projects${path}`,
      { method, headers: { authorization: `Bearer ${key}` } },
      { database: adminLayer, replays },
    ),
    ({ status, body }) => ({ status, body }),
  );

const decodeObject = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Unknown),
);

const decodeListing = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ id: Schema.String })),
    has_next: Schema.Boolean,
  }),
);

const ids = (path: string) =>
  Effect.map(send(path), ({ status, body }) => {
    expect(status).toBe(200);
    const listed = decodeListing(body);
    return {
      ids: listed.results.map((each) => each.id),
      more: listed.has_next,
    };
  });

const recording = (
  session: string,
  distinctId: string,
  startedHoursAgo: number,
  project = 1,
) => `insert into session_recordings
    (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
  values (${project}, '${session}', '${distinctId}',
    now() - interval '${startedHoursAgo} hours',
    now() - interval '${startedHoursAgo} hours' + interval '90 seconds', now())`;

const objectsOf = (session: string) =>
  [...bucket.objects.keys()].filter((key) =>
    key.startsWith(`p/1/s/${session}/`),
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    bucket.objects.clear();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, replay_erasures, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, settings) values ('phc_list', 'one', jsonb_build_object('session_recording_opt_in', true)), ('phc_list_other', 'two', jsonb_build_object('session_recording_opt_in', true))",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values
        ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}'),
        ('fixture-owner', ARRAY[2], 'two', '${yield* hashedKey(OTHER_KEY)}')`,
    );
    yield* query(
      `insert into persons (id, project_id, root_distinct_id, root_generation, properties) values ('${PERSON}', 1, 'ana', 0, '{"email": "ana@example.com"}')`,
    );
    yield* query(
      `insert into person_distinct_ids (project_id, distinct_id, person_id) values
        (1, 'ana', '${PERSON}'), (1, 'ana-phone', '${PERSON}')`,
    );
    for (const statement of [
      recording("recent", "ana", 1),
      recording("phone", "ana-phone", 30),
      recording("bob", "bob", 50),
      recording("old", "carol", 24 * 10),
      recording("theirs", "dave", 2, 2),
    ]) {
      yield* query(statement);
    }
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

const statusOf = (session: string, method: "GET" | "DELETE" = "GET") =>
  Effect.map(
    send(`/1/session_recordings/${session}/`, method),
    ({ status }) => status,
  );

layer(Layer.mergeAll(adminLayer, sinkLayer, testApp), {
  excludeTestServices: true,
})((it) => {
  describe("GET /api/projects/{id}/session_recordings/", () => {
    it.effect(
      "lists the last 3 days' recordings, newest first, in PostHog's shape",
      () =>
        Effect.gen(function* test() {
          const { status, body } = yield* send("/1/session_recordings/");
          expect(status).toBe(200);
          expect(Object.keys(decodeObject(body)).toSorted()).toEqual([
            "has_next",
            "results",
            "version",
          ]);
          expect(body).toMatchObject({
            results: [
              {
                id: "recent",
                distinct_id: "ana",
                recording_duration: 90,
                total_size: null,
                event_count: null,
                viewed: false,
                matches_filters: true,
                person: {
                  uuid: PERSON,
                  distinct_ids: ["ana"],
                  properties: { email: "ana@example.com" },
                },
              },
              { id: "phone" },
              { id: "bob" },
            ],
            has_next: false,
            version: 4,
          });
          expect((yield* ids("/1/session_recordings/")).ids).toEqual([
            "recent",
            "phone",
            "bob",
          ]);
        }),
    );

    it.effect("filters by date, ISO or relative", () =>
      Effect.gen(function* test() {
        expect(
          (yield* ids("/1/session_recordings/?date_from=-30d")).ids,
        ).toEqual(["recent", "phone", "bob", "old"]);
        expect(
          (yield* ids("/1/session_recordings/?date_from=-36h")).ids,
        ).toEqual(["recent", "phone"]);
        expect(
          (yield* ids("/1/session_recordings/?date_from=-30d&date_to=-2d")).ids,
        ).toEqual(["bob", "old"]);
        const since = new Date(Date.now() - 2 * 3_600_000).toISOString();
        expect(
          (yield* ids(`/1/session_recordings/?date_from=${since}`)).ids,
        ).toEqual(["recent"]);
      }),
    );

    it.effect("filters by person and by distinct IDs", () =>
      Effect.gen(function* test() {
        expect(
          (yield* ids(`/1/session_recordings/?person_uuid=${PERSON}`)).ids,
        ).toEqual(["recent", "phone"]);
        expect(
          (yield* ids(
            `/1/session_recordings/?distinct_ids=${encodeURIComponent('["bob","carol"]')}&date_from=-30d`,
          )).ids,
        ).toEqual(["bob", "old"]);
        expect(
          (yield* ids(
            `/1/session_recordings/?session_ids=${encodeURIComponent('["old"]')}`,
          )).ids,
        ).toEqual(["old"]);
        expect(
          (yield* ids(
            `/1/session_recordings/?session_ids=${encodeURIComponent('["old","recent"]')}&date_from=-1d`,
          )).ids,
        ).toEqual(["old", "recent"]);
        expect(
          (yield* ids(
            `/1/session_recordings/?session_ids=${encodeURIComponent('["old","recent"]')}&date_from=-1d&filter_session_ids_by_date=1`,
          )).ids,
        ).toEqual(["recent"]);
        expect(
          (yield* ids("/1/session_recordings/?session_ids=%5B%5D")).ids,
        ).toEqual([]);
        expect(
          (yield* ids(
            `/1/session_recordings/?person_uuid=${PERSON}&distinct_ids=${encodeURIComponent('["bob"]')}`,
          )).ids,
        ).toEqual(["recent", "phone", "bob"]);
      }),
    );

    it.effect("starts -3d at midnight three days ago, as PostHog does", () =>
      Effect.gen(function* test() {
        yield* query(
          `insert into session_recordings
              (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
            values (1, 'dawn', 'erin',
              date_trunc('day', now() at time zone 'utc') at time zone 'utc' - interval '3 days' + interval '1 second',
              date_trunc('day', now() at time zone 'utc') at time zone 'utc' - interval '3 days' + interval '90 seconds', now())`,
        );
        expect((yield* ids("/1/session_recordings/")).ids).toContain("dawn");
      }),
    );

    it.effect("takes a date-only date_to as the whole day", () =>
      Effect.gen(function* test() {
        const day = new Date(Date.now() - 3_600_000).toISOString().slice(0, 10);
        expect(
          (yield* ids(`/1/session_recordings/?date_to=${day}`)).ids,
        ).toContain("recent");
        expect(
          (yield* ids(`/1/session_recordings/?date_to=${day}T00:00:00Z`)).ids,
        ).not.toContain("recent");
      }),
    );

    it.effect("pages with limit and offset", () =>
      Effect.gen(function* test() {
        expect(yield* ids("/1/session_recordings/?limit=2")).toEqual({
          ids: ["recent", "phone"],
          more: true,
        });
        expect(yield* ids("/1/session_recordings/?limit=2&offset=2")).toEqual({
          ids: ["bob"],
          more: false,
        });
      }),
    );

    it.effect("refuses filters it can't read, as PostHog does", () =>
      Effect.gen(function* test() {
        for (const bad of [
          "distinct_ids=bob",
          "session_ids=%22old%22",
          "person_uuid=nope",
          "date_from=20261209",
          "date_from=-999999y",
          "date_from=-10000y",
          "events=%5B%7B%22id%22%3A%22x%22%7D%5D",
          "comment_text=hi",
          "order=bogus",
          "order=recording_duration",
          "order_direction=desc",
          "after=%21%21%21",
        ]) {
          const { status, body } = yield* send(`/1/session_recordings/?${bad}`);
          expect(status, bad).toBe(400);
          expect(body, bad).toMatchObject({ type: "validation_error" });
        }
      }),
    );

    it.effect("lists only the project's own recordings", () =>
      Effect.gen(function* test() {
        expect((yield* ids("/1/session_recordings/")).ids).not.toContain(
          "theirs",
        );
        const theirs = yield* send("/2/session_recordings/", "GET", OTHER_KEY);
        expect(theirs.body).toMatchObject({ results: [{ id: "theirs" }] });
        expect((yield* send("/2/session_recordings/")).status).toBe(403);
      }),
    );
  });

  describe("DELETE /api/projects/{id}/session_recordings/{id}/", () => {
    it.effect(
      "deletes rows and blocks, and answers a repeat with 204 (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/session_replay/backend/presentation/views/recordings.py#L459-L497)",
      () =>
        Effect.gen(function* test() {
          yield* write([
            snapshot("doomed", "0193f6d2-7c1e-7000-8000-0000000000d1"),
            snapshot("kept", "0193f6d2-7c1e-7000-8000-0000000000d2"),
          ]);
          expect(objectsOf("doomed")).not.toEqual([]);
          expect(yield* statusOf("doomed", "DELETE")).toBe(204);
          expect(objectsOf("doomed")).toEqual([]);
          expect(objectsOf("kept")).not.toEqual([]);
          expect(
            yield* query(
              "select session_id from session_recordings where session_id = 'doomed' union all select session_id from session_recording_blocks where session_id = 'doomed' union all select session_id from replay_erasures where erased_at is null",
            ),
          ).toEqual([]);
          expect(yield* statusOf("doomed", "DELETE")).toBe(204);
          expect(yield* statusOf("doomed")).toBe(404);
        }),
    );

    it.effect(
      "keeps a recording deleted when its session sends more, even one never seen",
      () =>
        Effect.gen(function* test() {
          yield* write([
            snapshot("open", "0193f6d2-7c1e-7000-8000-0000000000e1"),
          ]);
          expect(yield* statusOf("open", "DELETE")).toBe(204);
          yield* write([
            snapshot("open", "0193f6d2-7c1e-7000-8000-0000000000e2"),
          ]);
          expect(yield* statusOf("open")).toBe(404);
          expect(
            (yield* ids("/1/session_recordings/?session_ids=[%22open%22]")).ids,
          ).toEqual([]);
          expect(objectsOf("open")).toEqual([]);
          expect(
            yield* query(
              "select session_id from session_recordings where session_id = 'open' union all select session_id from session_recording_blocks where session_id = 'open'",
            ),
          ).toEqual([]);
          expect(yield* statusOf("open", "DELETE")).toBe(204);
          expect(yield* statusOf("never", "DELETE")).toBe(204);
          expect(yield* statusOf("not.a.session", "DELETE")).toBe(204);
          yield* write([
            snapshot("never", "0193f6d2-7c1e-7000-8000-0000000000e4"),
          ]);
          expect(yield* statusOf("never")).toBe(404);
        }),
    );

    it.effect(
      "hides a deleted session immediately and removes late uploads through scheduled retention",
      () =>
        Effect.gen(function* () {
          yield* write([
            snapshot("late", "0193f6d2-7c1e-7000-8000-0000000000c1"),
          ]);
          expect(objectsOf("late")).toHaveLength(1);
          expect(yield* statusOf("late", "DELETE")).toBe(204);
          expect(objectsOf("late")).toEqual([]);
          expect(yield* statusOf("late")).toBe(404);
          yield* write([
            snapshot("late", "0193f6d2-7c1e-7000-8000-0000000000c2"),
          ]);
          expect(yield* statusOf("late")).toBe(404);
          expect(
            (yield* ids("/1/session_recordings/?session_ids=[%22late%22]")).ids,
          ).toEqual([]);
          yield* checkLateCleanup(replays, objectsOf);
          expect(yield* statusOf("late")).toBe(404);
        }),
    );
    it.effect("answers both of two simultaneous deletes with 204", () =>
      Effect.gen(function* test() {
        yield* write([
          snapshot("twice", "0193f6d2-7c1e-7000-8000-0000000000e3"),
        ]);
        const twice = statusOf("twice", "DELETE");
        const both = Effect.all([twice, twice], { concurrency: 2 });
        expect(yield* both).toEqual([204, 204]);
        expect(objectsOf("twice")).toEqual([]);
      }),
    );

    it.effect("leaves another project's recording alone", () =>
      Effect.gen(function* test() {
        expect(
          (yield* send("/2/session_recordings/recent/", "DELETE", OTHER_KEY))
            .status,
        ).toBe(204);
        expect(yield* statusOf("recent")).toBe(200);
      }),
    );

    it.effect(
      "keeps the blocks queued for the scheduled run when storage fails",
      () =>
        Effect.gen(function* test() {
          yield* write([
            snapshot("stuck", "0193f6d2-7c1e-7000-8000-0000000000d3"),
          ]);
          bucket.control.failing = true;
          const status = yield* statusOf("stuck", "DELETE");
          bucket.control.failing = false;
          expect(status).toBe(204);
          expect(objectsOf("stuck")).not.toEqual([]);
          expect(
            yield* query(
              "select session_id as id from replay_erasures where erased_at is null",
            ),
          ).toEqual([{ id: "stuck" }]);
        }),
    );
  });
});
