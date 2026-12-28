import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Result } from "effect";

import { memoryBucket } from "../testing/memory-bucket.ts";
import { stageReplay } from "../testing/stage-replay.ts";
import { recordingInfo } from "./fold-page.ts";
import {
  bucketReplayStore,
  committedBlock,
  ReplayStoreError,
} from "./replay-store.ts";
import { toSnapshotChunks } from "./snapshots.ts";
import type { RecordingInfo } from "./stream-replay.ts";

const first = <Item>(items: readonly Item[]) => {
  const item = items[0];
  if (item === undefined) {
    throw new Error("Missing fixture");
  }
  return item;
};
const now = "2026-12-07T12:00:00.000Z";
const chunks = toSnapshotChunks(
  [
    {
      token: "token",
      uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
      event: "$snapshot",
      distinctId: "actor",
      timestamp: now,
      receivedAt: now,
      properties: {
        $session_id: "s1",
        $snapshot_data: [{ timestamp: Date.parse(now), data: "private漢字" }],
      },
    },
  ],
  new Map([["token", 1]]),
);
const row = (info: RecordingInfo) => ({
  kind: "recording" as const,
  project_id: 1,
  session_id: "s1",
  uuid: info.uuid,
  event: "$recording_info",
  properties: JSON.stringify(info),
  timestamp: now,
  received_at: now,
  request_index: 0,
  distinct_id: "actor",
});

describe("stream replay", () => {
  it.effect(
    "lost PUT response then lost metadata response reuses exactly one readable object",
    () =>
      Effect.gen(function* () {
        const bucket = memoryBucket();
        const store = bucketReplayStore(bucket);
        const lost = {
          ...store,
          put: (chunk: Parameters<typeof store.put>[0]) =>
            Effect.andThen(
              store.put(chunk),
              Effect.fail(new ReplayStoreError({ cause: "lost response" })),
            ),
        };
        expect(
          Exit.isFailure(yield* Effect.exit(stageReplay(lost, chunks))),
        ).toBe(true);
        expect(bucket.objects.size).toBe(1);
        const infos = yield* stageReplay(store, chunks);
        expect(yield* stageReplay(store, chunks)).toEqual(infos);
        const info = first(infos);
        expect(bucket.objects.size).toBe(1);
        expect(JSON.stringify(infos)).not.toContain("private");
        expect(Result.getOrThrow(recordingInfo(row(info)))).toEqual(info);
        expect([...bucket.objects.keys()]).toEqual([info.objectKey]);
        expect(
          yield* store.read([committedBlock(1, "s1", info.objectKey)]),
        ).toEqual([first(chunks).body]);
      }),
  );
  it.effect("scope and key checks reject mismatched metadata", () =>
    Effect.gen(function* () {
      const infos = yield* stageReplay(
        bucketReplayStore(memoryBucket()),
        chunks,
      );
      const info = first(infos);
      for (const patch of [
        { project_id: 2 },
        { session_id: "s2" },
        { distinct_id: "other" },
        { kind: "event" as const, event: "capture" },
      ]) {
        expect(
          Result.isFailure(recordingInfo({ ...row(info), ...patch })),
        ).toBe(true);
      }
      for (const patch of [
        { objectKey: info.objectKey.replace("p/1/", "p/2/") },
        { size: 1 },
        {
          snapshots: [{ ...first(info.snapshots), eventCount: -1 }],
        },
        { snapshots: [] },
        { objectKey: `${info.objectKey}x` },
      ]) {
        expect(
          Result.isFailure(recordingInfo(row({ ...info, ...patch }))),
        ).toBe(true);
      }
    }),
  );
  it.effect("invalid metadata never writes an object", () =>
    Effect.gen(function* () {
      const bucket = memoryBucket();
      for (const patch of [
        { snapshotSource: "x".repeat(65_536) },
        {
          snapshots: [{ ...first(first(chunks).snapshots), firstMs: 1e20 }],
        },
        { sessionId: "../bad" },
      ]) {
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              stageReplay(bucketReplayStore(bucket), [
                first(chunks),
                { ...first(chunks), ...patch },
              ]),
            ),
          ),
        ).toBe(true);
      }
      expect(bucket.objects.size).toBe(0);
    }),
  );
});
