import { gzipSync } from "node:zlib";

import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";

import { pipelineEventSink } from "@/server/storage/pipeline-sink";
import { bucketReplayStore } from "@/server/storage/replay-store";
import type { StreamRecord } from "@/server/storage/stream-record";
import { ORIGIN, serve, testApp } from "@/server/testing/app";
import { call, onEachDatabase, TestDatabase } from "@/server/testing/databases";
import { foldRows } from "@/server/testing/fold-records";
import { addKey } from "@/server/testing/keys";
import { memoryBucket } from "@/server/testing/memory-bucket";
import { addProject } from "@/server/testing/projects";
import { freshTokens } from "@/server/testing/token-cache";

import { snapshotsAtom } from "./recordings.ts";
import { fakeApi } from "./testing/fake-api.ts";

const TOKEN = "phc_large";
const KEY = "phx_large";
const LIMIT_BYTES = 2 * 1024 * 1024;

const page = {
  node: {
    type: 0,
    childNodes: Array.from({ length: 5000 }, (_row, index) => ({
      type: 3,
      id: index,
      textContent: `row ${index}`,
    })),
  },
  initialOffset: { left: 0, top: 0 },
};

const recording = (time: number, pad: string) =>
  JSON.stringify([
    {
      event: "$snapshot",
      properties: {
        token: TOKEN,
        distinct_id: "ana",
        $session_id: "s1",
        $window_id: "w1",
        $snapshot_data: [
          {
            type: 2,
            timestamp: time,
            cv: "2024-10",
            data: gzipSync(JSON.stringify(page)).toString("latin1"),
          },
          { type: 3, timestamp: time + 1, data: { source: 1, pad } },
        ],
      },
    },
  ]);

onEachDatabase("the largest recording requests", (it) => {
  it.effect("are stored and play, over several reads", () =>
    Effect.gen(function* () {
      yield* addProject(TOKEN, {
        settings: { session_recording_opt_in: true },
      });
      yield* addKey(KEY);
      const { layer: database } = yield* TestDatabase;
      const replays = bucketReplayStore(memoryBucket());
      const stored: StreamRecord[] = [];
      const sink = pipelineEventSink(
        { database, tokens: freshTokens() },
        {
          append: (rows) =>
            Effect.sync(() => {
              stored.push(...rows);
            }),
        },
        replays,
      );
      const now = Date.now();
      const times = Array.from(
        { length: 10 },
        (_unused, at) => now + at * 1000,
      );
      const pad = "x".repeat(
        LIMIT_BYTES - Buffer.byteLength(recording(now, "")),
      );
      for (const time of times) {
        const body = recording(time, pad);
        expect(Buffer.byteLength(body)).toBe(LIMIT_BYTES);
        const { status } = yield* call(
          "/s/?compression=gzip-js",
          { method: "POST", body: gzipSync(body) },
          { sink, replays },
        );
        expect(status).toBe(200);
      }
      yield* foldRows(null, 1, stored);
      let reads = 0;
      const windows = yield* Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* AtomRegistry.getResult(
          registry,
          snapshotsAtom({ projectId: 1, sessionId: "s1" }),
          { suspendOnWaiting: true },
        );
      }).pipe(
        Effect.provide(
          fakeApi(ORIGIN, (request) => {
            if (new URL(request.url).searchParams.has("start_blob_key")) {
              reads += 1;
            }
            const headers = new Headers(request.headers);
            headers.set("authorization", `Bearer ${KEY}`);
            return Effect.runPromise(
              serve(new Request(request, { headers }), {
                database,
                replays,
              }).pipe(Effect.provide(testApp)),
            );
          }),
        ),
      );
      expect(reads).toBe(3);
      expect(windows).toMatchObject([
        {
          id: "w1",
          events: times.flatMap((time) => [
            { type: 2, timestamp: time, data: page },
            { type: 3, timestamp: time + 1, data: { source: 1, pad } },
          ]),
        },
      ]);
    }),
  );
});
