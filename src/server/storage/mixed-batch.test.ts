import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { call, testApp } from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import type { Answer } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_test";
const setup = () => {
  const bucket = memoryBucket();
  const pages: StreamRecord[][] = [];
  const statements: string[] = [];
  const state = { active: true, failAt: 0 };
  const query: Answer = (sql) => {
    statements.push(sql.trim());
    return tokenDigest(token).pipe(
      Effect.map((digest) =>
        state.active
          ? [
              {
                id: "42",
                digest,
                anonymizeIps: true,
                settings: { session_recording_opt_in: true },
                erased: [],
                recordingSet: true,
                recordingOptIn: true,
              },
            ]
          : [],
      ),
      Effect.provide(WebCryptoLayer),
    );
  };
  const pg = scriptedPg(query);
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream({
      send(rows) {
        pages.push(rows);
        return pages.length === state.failAt
          ? Promise.reject(new Error("Too many subrequests."))
          : Promise.resolve();
      },
    }),
    bucketReplayStore(bucket),
  );
  return { sink, pages, bucket, state, statements };
};

const sessionId = (index: number) =>
  `0190a6f1-0000-7000-8000-${String(index).padStart(12, "0")}`;

const fixture = (bytes: number) => {
  const batch = [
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
  return batch;
};
const post = (
  ctx: ReturnType<typeof setup>,
  path: string,
  batch: readonly unknown[],
) =>
  call(
    path,
    { method: "POST", body: JSON.stringify({ api_key: token, batch }) },
    { sink: ctx.sink },
  );
const page = { event: "$pageview", properties: { distinct_id: "u1" } };
const snapshot = (props: object = {}) => ({
  event: "$snapshot",
  properties: {
    distinct_id: "u1",
    $session_id: "session",
    $snapshot_data: [{ type: 3, timestamp: 1 }],
    ...props,
  },
});
layer(testApp)((it) => {
  for (const path of ["/batch/", "/e/", "/capture/"]) {
    it.effect(
      `${path} refuses the full oversized 18 x 900KB mixed batch before writes`,
      () =>
        Effect.gen(function* () {
          const ctx = setup();
          expect((yield* post(ctx, path, fixture(900_000))).status).toBe(413);
          expect(ctx.pages).toEqual([]);
          expect(ctx.bucket.objects.size).toBe(0);
        }),
    );
    it.effect(`${path} accepts 18 x 200KB fragments and a page view`, () =>
      Effect.gen(function* () {
        const ctx = setup();
        const response = yield* post(ctx, path, fixture(200_000));
        expect(response.status).toBe(200);
        expect(ctx.pages).toMatchObject([
          [
            {
              event: "$pageview",
              request_index: 18,
              project_id: 42,
              distinct_id: "u1",
            },
          ],
        ]);
        expect(ctx.bucket.objects.size).toBe(0);
      }),
    );
    it.effect(`${path} snapshot-only is a PG-compatible no-op`, () =>
      Effect.gen(function* () {
        const ctx = setup();
        expect((yield* post(ctx, path, [snapshot()])).status).toBe(200);
        expect(ctx.pages).toEqual([]);
        expect(ctx.bucket.objects.size).toBe(0);
      }),
    );
    it.effect(
      `${path} skips a malformed snapshot and stores the page view`,
      () =>
        Effect.gen(function* () {
          const ctx = setup();
          for (const bad of [
            snapshot({ $snapshot_data: undefined }),
            snapshot({ $snapshot_data: "oops" }),
            snapshot({ $snapshot_data: [] }),
            snapshot({ $session_id: "../bad" }),
            snapshot({ $window_id: "x".repeat(1025) }),
          ]) {
            expect((yield* post(ctx, path, [page, bad])).status).toBe(200);
          }
          expect(ctx.pages.map((rows) => rows.map((row) => row.event))).toEqual(
            Array.from({ length: 5 }, () => ["$pageview"]),
          );
          expect(ctx.bucket.objects.size).toBe(0);
        }),
    );
    it.effect(`${path} unresolved send still fails`, () =>
      Effect.gen(function* () {
        const ctx = setup();
        ctx.state.failAt = 1;
        expect(
          (yield* post(ctx, path, [
            page,
            snapshot(),
            { ...page, event: "click" },
          ])).status,
        ).toBe(503);
        expect(ctx.pages).toMatchObject([
          [
            { event: "$pageview", request_index: 0 },
            { event: "click", request_index: 2 },
          ],
        ]);
        expect(ctx.bucket.objects.size).toBe(0);
      }),
    );
  }
  it.effect("/s/ keeps replay handling", () =>
    Effect.gen(function* () {
      const ctx = setup();
      expect(
        (yield* post(ctx, "/s/", [snapshot({ $snapshot_data: null })])).status,
      ).toBe(400);
      expect(ctx.pages).toEqual([]);
      expect(ctx.bucket.objects.size).toBe(0);
      expect((yield* post(ctx, "/s/", [snapshot()])).status).toBe(200);
      expect(ctx.pages).toMatchObject([
        [{ kind: "recording", event: "$recording_info" }],
      ]);
      expect(ctx.bucket.objects.size).toBe(1);
    }),
  );
  it.effect(
    "/s/ accepts frames without a time, and stores only the others",
    () =>
      Effect.gen(function* () {
        const ctx = setup();
        const untimed = snapshot({ $snapshot_data: [{ type: 3, data: {} }] });
        expect((yield* post(ctx, "/s/", [untimed])).status).toBe(200);
        const empty = snapshot({ $snapshot_data: [] });
        expect((yield* post(setup(), "/s/", [empty])).status).toBe(200);
        expect(ctx.pages.flat()).toEqual([]);
        expect(ctx.bucket.objects.size).toBe(0);
        const mixed = setup();
        const timed = snapshot({ $session_id: "timed" });
        expect((yield* post(mixed, "/s/", [untimed, timed])).status).toBe(200);
        expect(mixed.pages.flat()).toMatchObject([
          { kind: "recording", session_id: "timed" },
        ]);
        expect(mixed.bucket.objects.size).toBe(1);
      }),
  );
});
