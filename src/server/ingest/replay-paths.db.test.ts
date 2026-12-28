import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { Recordings } from "../../recordings/recordings.ts";
import { eraseReplays } from "../storage/replay-erasures.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { MAX_REPLAY_SESSIONS } from "./replay-request.ts";

const bucket = memoryBucket();

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const count = (table: string) =>
  Effect.map(
    query<{ count: number }>(`select count(*)::int as count from ${table}`),
    (rows) => rows[0]?.count,
  );

const sessionId = (index: number) =>
  `0190a6f1-0000-7000-8000-${String(index).padStart(12, "0")}`;

const snapshot = (session: string) => ({
  event: "$snapshot",
  properties: {
    distinct_id: "u1",
    $session_id: session,
    $snapshot_data: [{ type: 3, timestamp: 1 }],
  },
});

const mixedBatch = (bytes: number) => [
  ...Array.from({ length: 18 }, (_unused, index) => ({
    event: "$snapshot",
    properties: {
      distinct_id: "u1",
      $session_id: sessionId(index),
      $window_id: "w",
      $snapshot_data: [
        {
          type: 3,
          timestamp: 1,
          data: { pad: "x".repeat(bytes) },
        },
      ],
    },
  })),
  { event: "$pageview", properties: { distinct_id: "u1" } },
];

const capture = (path: string, batch: readonly unknown[]) =>
  app.call(
    path,
    {
      method: "POST",
      body: JSON.stringify({ api_key: "phc_test", batch }),
    },
    { database: adminLayer, replays: bucketReplayStore(bucket) },
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    bucket.objects.clear();
    yield* query(
      "truncate basin_receipts, basin_retention, person_distinct_ids, persons, session_recordings, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, settings) values ('phc_test', 'test', jsonb_build_object('session_recording_opt_in', true))",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, app.testApp), {
  excludeTestServices: true,
})("recordings by capture path", (it) => {
  it.effect.each(["/batch/", "/e/", "/capture/"])(
    "drops $snapshot sent to %s, storing neither an event nor a recording, and keeps the batch's other events",
    (path) =>
      Effect.gen(function* test() {
        expect((yield* capture(path, mixedBatch(900_000))).status).toBe(413);
        expect(sentRows).toHaveLength(0);
        expect(yield* count("session_recordings")).toBe(0);
        expect(bucket.objects.size).toBe(0);
        expect((yield* capture(path, mixedBatch(200_000))).status).toBe(200);
        expect(yield* count("session_recordings")).toBe(0);
        expect(bucket.objects.size).toBe(0);
        expect(sentRows.map(({ event }) => event)).toEqual(["$pageview"]);
        expect(
          yield* query(
            "select project_id::int, event, count::int as total from event_counts",
          ),
        ).toEqual([{ project_id: 1, event: "$pageview", total: 1 }]);
        expect(yield* query("select event from basin_receipts")).toEqual([
          { event: "$pageview" },
        ]);
      }),
  );

  it.effect.each(["/s", "/s/", "/s//"])(
    "stores a recording sent to %s",
    (path) =>
      Effect.gen(function* () {
        expect((yield* capture(path, [snapshot(sessionId(0))])).status).toBe(
          200,
        );
        expect(yield* count("session_recordings")).toBe(1);
        expect(bucket.objects.size).toBe(1);
      }),
  );

  it.effect(
    "refuses a /s/ request naming more sessions than its cap, and stores nothing",
    () =>
      Effect.gen(function* test() {
        const batch = Array.from({ length: 5000 }, (_unused, index) =>
          snapshot(sessionId(index)),
        );
        expect((yield* capture("/s/", batch)).status).toBe(413);
        const answer = yield* capture(
          "/s/",
          batch.slice(0, MAX_REPLAY_SESSIONS + 1),
        );
        expect(answer.status).toBe(400);
        expect(answer.text).toBe(
          `replay request names more than ${MAX_REPLAY_SESSIONS} sessions`,
        );
        expect(yield* count("session_recordings")).toBe(0);
        expect(bucket.objects.size).toBe(0);
      }),
  );

  it.effect(
    "keeps each session of a /s/ request apart, so an erased one stays erased",
    () =>
      Effect.gen(function* test() {
        yield* query(
          `insert into replay_erasures (project_id, session_id) values (1, '${sessionId(1)}')`,
        );
        const answer = yield* capture("/s/", [
          snapshot(sessionId(0)),
          snapshot(sessionId(1)),
        ]);
        expect(answer.status).toBe(200);
        expect(
          yield* query("select session_id from session_recordings"),
        ).toEqual([{ session_id: sessionId(0) }]);
        expect(
          yield* query("select session_id from session_recording_blocks"),
        ).toEqual([{ session_id: sessionId(0) }]);
        const firstPage = undefined;
        const queued = (yield* Recordings).pendingErasures({
          limit: 10,
          after: firstPage,
          skipProjects: [],
        });
        const pending = yield* queued;
        expect(pending).toMatchObject([
          { projectId: 1, sessionId: sessionId(1) },
        ]);
        expect(
          (yield* eraseReplays(bucketReplayStore(bucket), pending)).erased,
        ).toBe(1);
        expect(yield* queued).toEqual([]);
        expect(
          [...bucket.objects.keys()].map((key) => key.split("/")[3]),
        ).toEqual([sessionId(0)]);
      }),
  );

  it.effect(
    "refuses a /s/ request with an event missing snapshot data, as PostHog does",
    () =>
      Effect.gen(function* test() {
        const { $snapshot_data: _dropped, ...bare } = snapshot(
          sessionId(1),
        ).properties;
        const answer = yield* capture("/s/", [
          snapshot(sessionId(0)),
          { event: "$snapshot", properties: bare },
        ]);
        expect(answer.status).toBe(400);
        expect(answer.text).toBe(
          "replay event submitted without snapshot data",
        );
        expect(yield* count("session_recordings")).toBe(0);
        expect(bucket.objects.size).toBe(0);
      }),
  );
});
