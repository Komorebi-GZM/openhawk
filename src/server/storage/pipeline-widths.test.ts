import { expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink, StorageError } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { call, testApp } from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { deliverCapture } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { decodeStreamRecord } from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

const token = "phc_a";
const now = "2026-12-07T12:00:00.000Z";
const base: IngestEvent = {
  token,
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "a",
  distinctId: "actor",
  timestamp: now,
  receivedAt: now,
  properties: {},
};
const make = () => {
  const rows: StreamRecord[] = [];
  const bucket = memoryBucket();
  const sink = EventSink.of({
    write: (events, options) =>
      deliverCapture(
        events,
        {
          ids: new Map([[token, 1]]),
          recording: new Set([token]),
          anonymizing: new Set(),
        },
        options?.replay === true,
        pipelineEventStream({
          send(batch) {
            rows.push(...batch);
            return Promise.resolve();
          },
        }),
        bucketReplayStore(bucket),
      ).pipe(
        Effect.provide(WebCryptoLayer),
        Effect.mapError((cause) => new StorageError({ cause })),
      ),
  });
  return { sink, bucket, rows };
};
const group = (type: string, key: unknown) => ({
  ...base,
  event: "$groupidentify",
  properties: { $group_type: type, $group_key: key },
});
const snapshot = (id: string) => ({
  ...base,
  event: "$snapshot",
  properties: {
    $session_id: id,
    $snapshot_data: [{ type: 3, timestamp: 1234 }],
  },
});
const wide = "😀".repeat(400);
const groupType = "界".repeat(400);
const groupKey = "😀".repeat(200);
const actor = "😀".repeat(200);

const v1 = (uuid: string, event: string, properties: object) => ({
  event,
  uuid,
  properties,
  distinct_id: "actor",
  timestamp: now,
  options: {},
});
const sendV1 = (sink: EventSink["Service"], batch: readonly object[]) =>
  call(
    "/i/v1/analytics/events",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "posthog-node/6.8.3",
        "posthog-sdk-info": "posthog-node/6.8.3",
        "posthog-attempt": "1",
        "posthog-request-id": "0193f6d2-7c1e-7000-8000-0000000000ff",
        "posthog-request-timestamp": now,
      },
      body: JSON.stringify({ created_at: now, batch }),
    },
    { sink },
  );
const compact = (id: string) => id.replaceAll("-", "").toUpperCase();
const uuid = (suffix: string) => `0193f6d2-7c1e-7000-8000-00000000000${suffix}`;
layer(testApp)((it) => {
  it.effect("preserves exact-limit indexed fields and records", () =>
    Effect.gen(function* () {
      const { rows, sink } = make();
      yield* sink.write([
        { ...base, event: wide, distinctId: actor },
        group(groupType, groupKey),
        {
          ...base,
          event: "$identify",
          properties: { $anon_distinct_id: wide },
        },
      ]);
      yield* sink.write([snapshot("r".repeat(70))], { replay: true });
      expect(rows).toHaveLength(4);
      expect(rows[0]).toMatchObject({ distinct_id: actor, event: wide });
      expect(rows[1]?.properties).toContain(groupKey);
      expect(rows[2]?.properties).toContain(wide);
      expect(rows[3]?.session_id).toBe("r".repeat(70));
      expect(
        Result.isFailure(
          decodeStreamRecord({ ...rows[0], fingerprint: "x".repeat(129) }),
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "rejects oversized indexed components before sending even a valid prefix",
    () =>
      Effect.gen(function* () {
        const { rows, sink, bucket } = make();
        for (const item of [
          { ...base, event: `${wide}a` },
          { ...base, distinctId: `${actor}a` },
          { ...base, distinctId: "a".repeat(201) },
          snapshot("r".repeat(71)),
          { ...snapshot("x"), distinctId: `${actor}x` },
        ]) {
          const error = yield* Effect.flip(
            sink.write([snapshot("ok"), base, item], { replay: true }),
          );
          expect(error.cause).toMatchObject({ status: 400 });
        }
        expect(rows).toEqual([]);
        expect(bucket.objects.size).toBe(0);
      }),
  );

  it.effect(
    "v1 reports every indexed-metadata drop while sending valid events in input order",
    () =>
      Effect.gen(function* () {
        const { sink, rows } = make();
        const reply = yield* sendV1(sink, [
          v1(uuid("a"), "before", {}),
          v1(uuid("b"), "$groupidentify", {
            $group_type: "team",
            $group_key: `${wide}x`,
          }),
          v1(uuid("c"), "membership", {
            $groups: { [`${groupType}x`]: "team" },
          }),
          v1(uuid("d"), "$identify", { $anon_distinct_id: `${wide}x` }),
          v1(uuid("e"), "$create_alias", { alias: "x".repeat(401) }),
          v1(uuid("f"), "$merge_dangerously", { alias: wide }),
        ]);
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
          results: {
            [uuid("a")]: { result: "ok" },
            [uuid("b")]: { result: "drop", details: "group_key_too_large" },
            [uuid("c")]: { result: "ok" },
            [uuid("d")]: { result: "ok" },
            [uuid("e")]: { result: "ok" },
            [uuid("f")]: { result: "ok" },
          },
        });
        expect(rows.map((row) => row.uuid)).toEqual(
          ["a", "c", "d", "e", "f"].map((last) => uuid(last)),
        );
      }),
  );
  it.effect(
    "v1 decides the first canonical UUID before validating duplicates",
    () =>
      Effect.gen(function* () {
        const { sink, rows } = make();
        const bad = (id: string) =>
          v1(id, "$groupidentify", { $group_key: `${wide}z` });

        const reply = yield* sendV1(sink, [
          bad(uuid("a")),
          v1(compact(uuid("a")), "ignored", {}),
          v1(uuid("b"), "keep", {}),
          bad(compact(uuid("b"))),
          bad(uuid("a")),
        ]);
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
          results: {
            [uuid("a")]: {
              result: "drop",
              details: "group_key_too_large",
              duplicates_dropped: 2,
            },
            [uuid("b")]: { result: "ok", duplicates_dropped: 1 },
          },
        });
        expect(rows.map((row) => row.event)).toEqual(["keep"]);
      }),
  );
  it.effect("legacy batches keep an event with an oversized alias", () =>
    Effect.gen(function* () {
      const { sink, rows } = make();
      const result = yield* call(
        "/batch/",
        {
          method: "POST",
          body: JSON.stringify({
            api_key: token,
            batch: [
              v1(uuid("a"), "valid", {}),
              v1(uuid("b"), "$create_alias", { alias: `${wide}x` }),
            ],
          }),
        },
        { sink },
      );
      expect(result.status).toBe(200);
      expect(rows.map((row) => row.event)).toEqual(["valid", "$create_alias"]);
    }),
  );
  it.effect(
    "classifies malformed record data without swallowing a decoder defect",
    () =>
      Effect.gen(function* () {
        const { rows, sink } = make();
        yield* sink.write([base]);
        for (const patch of [
          { properties: "{" },
          { properties: "null" },
          { timestamp: "2026-99-99" },
          { distinct_id: `${actor}a` },
          { event: `${wide}a` },
        ]) {
          expect(
            Result.isFailure(decodeStreamRecord({ ...rows[0], ...patch })),
          ).toBe(true);
        }
        const fault = new Error("unexpected");
        expect(() =>
          decodeStreamRecord({
            get uuid() {
              throw fault;
            },
          }),
        ).toThrow(fault);
      }),
  );
});
