import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "./captured.ts";
import { addKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { addProject } from "./projects.ts";

const KEY = "phx_server_time";

export const clickAt = (timestamp: number) => [
  { type: 3, data: { source: 2, type: 2 }, timestamp },
];

export const recorder = Effect.gen(function* () {
  yield* addProject("phc_a", { settings: { session_recording_opt_in: true } });
  yield* addKey(KEY);
  const bucket = memoryBucket();
  const replays = bucketReplayStore(bucket);
  const api = yield* foldedApi(replays);
  const upload = (
    session: string,
    sentAt: number,
    snapshots: readonly {
      readonly uuid?: string | undefined;
      readonly frames: readonly object[];
    }[],
  ) =>
    Effect.gen(function* () {
      const { status } = yield* api.call(`/s/?_=${sentAt}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          snapshots.map(({ uuid, frames }) => ({
            event: "$snapshot",
            uuid,
            properties: {
              token: "phc_a",
              distinct_id: "ann",
              $session_id: session,
              $window_id: "w1",
              $snapshot_data: frames,
            },
          })),
        ),
      });
      expect(status).toBe(200);
    });
  const record = (
    session: string,
    sentAt: number,
    frames: readonly object[],
    uuid?: string,
  ) => Effect.andThen(upload(session, sentAt, [{ uuid, frames }]), api.fold);
  const ask = (
    path: string,
    method: "DELETE" | "GET" | "PATCH" | "POST",
    body?: object,
  ) =>
    api.call(`/api/projects/1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const read = (path: string) => ask(`session_recordings/${path}`, "GET");
  const files = (session: string) =>
    [...bucket.objects.keys()].filter((key) =>
      key.startsWith(`p/1/s/${session}/`),
    ).length;
  const played = (session: string) =>
    Effect.gen(function* () {
      const path = `${session}/snapshots/`;
      const { sources } = Schema.decodeUnknownSync(
        Schema.Struct({ sources: Schema.Array(Schema.Unknown) }),
      )((yield* read(path)).body);
      const { text } = yield* read(
        `${path}?source=blob_v2&start_blob_key=0&end_blob_key=${sources.length - 1}`,
      );
      return text;
    });
  return { ...api, ask, bucket, files, played, read, record, replays, upload };
});
