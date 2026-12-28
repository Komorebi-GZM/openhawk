import { expect } from "@effect/vitest";
import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { call, onEachDatabase, TestDatabase } from "../testing/databases.ts";
import { foldRows } from "../testing/fold-records.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { addProject } from "../testing/projects.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { freshTokens } from "../testing/token-cache.ts";

const TOKEN = "phc_outage";
const KEY = "phx_outage";
const LIMIT_MS = 20_000;
const LOST = new Error("Network connection lost.");

const settle = TestClock.withLive(Effect.sleep("5 millis"));

const advance = (ms: number) =>
  Effect.gen(function* () {
    for (let passed = 0; passed < ms; passed += 100) {
      yield* settle;
      yield* TestClock.adjust(100);
    }
    yield* settle;
  });

const uuidOf = (index: number) =>
  `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`;

const event = (index: number) => ({
  path: "/batch/",
  body: {
    api_key: TOKEN,
    batch: [
      {
        uuid: uuidOf(index),
        event: "signup",
        distinct_id: "ana",
        timestamp: new Date().toISOString(),
      },
    ],
  },
});

const recording = (index: number) => ({
  path: "/s/",
  body: {
    uuid: uuidOf(index),
    event: "$snapshot",
    properties: {
      token: TOKEN,
      distinct_id: "ana",
      $session_id: "s-outage",
      $snapshot_data: [{ type: 3, timestamp: Date.now(), data: { source: 1 } }],
    },
  },
});

const KINDS = [
  ["events", event],
  ["a recording", recording],
] as const;

const Listing = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const decodeListing = Schema.decodeUnknownSync(Listing);

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.now());
  yield* addProject(TOKEN, { settings: { session_recording_opt_in: true } });
  yield* addKey(KEY);
  resetSentRows();
  const { layer } = yield* TestDatabase;
  const replays = bucketReplayStore(memoryBucket());
  const pipelines: {
    failure: Error | undefined;
    storesFirst: boolean;
    tries: number;
  } = { failure: LOST, storesFirst: false, tries: 0 };
  const stored: StreamRecord[] = [];
  const sink = pipelineEventSink(
    { database: layer, tokens: freshTokens() },
    pipelineEventStream({
      send: (batch) => {
        pipelines.tries += 1;
        if (pipelines.failure === undefined || pipelines.storesFirst) {
          stored.push(...structuredClone(batch));
        }
        return pipelines.failure === undefined
          ? Promise.resolve()
          : Promise.reject(pipelines.failure);
      },
    }),
    replays,
  );
  const clock = yield* Clock.Clock;
  const post = ({ path, body }: ReturnType<typeof event | typeof recording>) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const { status } = yield* call(
        path,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { sink, replays, clock },
      );
      return { status, ms: (yield* Clock.currentTimeMillis) - started };
    });
  const read = (path: string) =>
    Effect.map(
      TestClock.withLive(
        withIssueArchive(
          call(
            `/api/projects/1${path}`,
            { headers: { authorization: `Bearer ${KEY}` } },
            { sink, replays },
          ),
          hawkqlSyntax,
        ),
      ),
      ({ body }) => body,
    );
  const fold = Effect.suspend(() => {
    sentRows.push(...stored);
    return TestClock.withLive(foldRows(null, 1, stored));
  });
  const listed = Effect.gen(function* () {
    yield* fold;
    const events = decodeListing(yield* read("/events/"));
    const recordings = decodeListing(yield* read("/session_recordings/"));
    return [...events.results, ...recordings.results].map(({ id }) => id);
  });
  return { pipelines, stored, post, read, listed };
});

onEachDatabase("a Pipelines outage", (it) => {
  it.effect.each(KINDS)("that passes keeps %s, once", ([, sent]) =>
    Effect.gen(function* () {
      const { pipelines, stored, post, listed } = yield* setup;
      const posting = yield* Effect.forkChild(post(sent(1)));
      yield* advance(5000);
      expect(posting.pollUnsafe()).toBeUndefined();
      pipelines.failure = undefined;
      yield* advance(3000);
      expect(yield* Fiber.join(posting)).toMatchObject({ status: 200 });
      expect(stored).toHaveLength(1);
      expect(yield* listed).toEqual([sent === event ? uuidOf(1) : "s-outage"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(KINDS)(
    "that stores %s but says it failed shows one",
    ([, sent]) =>
      Effect.gen(function* () {
        const { pipelines, stored, post, read, listed } = yield* setup;
        pipelines.storesFirst = true;
        const posting = yield* Effect.forkChild(post(sent(1)));
        while (pipelines.tries === 0) {
          yield* settle;
        }
        pipelines.failure = undefined;
        yield* advance(1000);
        expect(yield* Fiber.join(posting)).toMatchObject({ status: 200 });
        expect(stored).toHaveLength(2);
        expect(new Set(stored.map(({ uuid }) => uuid)).size).toBe(1);
        expect(yield* listed).toEqual([
          sent === event ? uuidOf(1) : "s-outage",
        ]);
        if (sent === recording) {
          expect(
            yield* read("/session_recordings/s-outage/snapshots/"),
          ).toMatchObject({ sources: [{ blob_key: "0" }] });
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(KINDS)("that lasts refuses %s after 20 seconds", ([, sent]) =>
    Effect.gen(function* () {
      const { pipelines, stored, post } = yield* setup;
      const posting = yield* Effect.forkChild(post(sent(1)));
      yield* advance(LIMIT_MS - 200);
      expect(posting.pollUnsafe()).toBeUndefined();
      yield* advance(400);
      expect(posting.pollUnsafe()).toBeDefined();
      const answered = yield* Fiber.join(posting);
      expect(answered.status).toBe(503);
      expect(answered.ms).toBeLessThanOrEqual(LIMIT_MS);
      const { tries } = pipelines;
      expect(tries).toBeGreaterThan(5);
      expect(tries).toBeLessThan(30);
      pipelines.failure = undefined;
      yield* advance(5000);
      expect(pipelines.tries).toBe(tries);
      expect(stored).toEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["the request has no calls left", new Error("Too many subrequests.")],
    ["the setting is missing", new TypeError("Cannot read properties")],
    ["the stream is missing", new Error("no such stream")],
  ] as const)("refuses at once when %s", ([, failure]) =>
    Effect.gen(function* () {
      const { pipelines, post } = yield* setup;
      pipelines.failure = failure;
      expect(yield* post(event(1))).toEqual({ status: 503, ms: 0 });
      expect(pipelines.tries).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("refuses events that can't be stored at once", () =>
    Effect.gen(function* () {
      const { pipelines, post } = yield* setup;
      const { path, body } = event(1);
      const large = body.batch.map((item) => ({
        ...item,
        properties: { text: "x".repeat(1_100_000) },
      }));
      expect(yield* post({ path, body: { ...body, batch: large } })).toEqual({
        status: 413,
        ms: 0,
      });
      expect(yield* post({ path: "/s/", body })).toEqual({
        status: 400,
        ms: 0,
      });
      expect(pipelines.tries).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
