import { expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { deliverCapture } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { decodeStreamRecord } from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

const base = {
  token: "project",
  event: "click",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  distinctId: "actor",
  receivedAt: "2026-12-13T00:00:00.000Z",
  timestamp: "2025-01-01T00:00:00.000Z",
};

const stored = (properties: Record<string, unknown>) =>
  Effect.gen(function* () {
    const rows: StreamRecord[] = [];
    yield* deliverCapture(
      [{ ...base, properties }],
      {
        ids: new Map([["project", 1]]),
        recording: new Set(),
        anonymizing: new Set(),
      },
      false,
      pipelineEventStream({
        send(batch) {
          rows.push(...batch);
          return Promise.resolve();
        },
      }),
      bucketReplayStore(memoryBucket()),
    ).pipe(Effect.provide(WebCryptoLayer));
    return rows;
  });

it.effect("stores what the sender said, and nothing when it didn't say", () =>
  Effect.gen(function* () {
    for (const said of [false, true]) {
      const [row] = yield* stored({ $process_person_profile: said });
      expect(row?.process_person).toBe(said);
    }
    for (const unsaid of [
      {},
      { $process_person_profile: null },
      { $process_person_profile: "false" },
      { $process_person_profile: 0 },
    ]) {
      const [row] = yield* stored(unsaid);
      expect(row).toMatchObject({ event: base.event });
      expect(row).not.toHaveProperty("process_person");
    }
  }),
);

it("leaves out a process_person that isn't a boolean", () => {
  const record = Result.getOrThrow(
    decodeStreamRecord({
      project_id: 1,
      uuid: base.uuid,
      event: base.event,
      distinct_id: base.distinctId,
      properties: "{}",
      timestamp: base.timestamp,
      received_at: base.receivedAt,
      kind: "event",
      request_index: 0,
      process_person: "false",
    }),
  );
  expect(record).not.toHaveProperty("process_person");
});
