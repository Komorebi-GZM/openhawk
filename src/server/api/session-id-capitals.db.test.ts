import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_session_ids";
const TOKEN = "phc_a";
const LOWER = "0199f6a2-7c1e-7b3d-9a4f-5e6d7c8b9a0f";
const UPPER = "0199F6A2-7C1E-7B3D-9A4F-5E6D7C8B9A0F";

const project = Effect.gen(function* () {
  yield* addProject(TOKEN, { settings: { session_recording_opt_in: true } });
  yield* addKey(KEY);
  const bucket = memoryBucket();
  const { call, fold } = yield* foldedApi(bucketReplayStore(bucket));
  const send = (
    path: string,
    body?: unknown,
    method: "DELETE" | "GET" | "POST" = "POST",
  ) =>
    call(path, {
      method,
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const now = Date.now();
  return {
    bucket,
    fold,
    send,
    api: (path: string, method: "DELETE" | "GET" = "GET") =>
      send(`/api/projects/1/${path}`, undefined, method),
    record: (session: string) =>
      send("/s/", {
        event: "$snapshot",
        properties: {
          token: TOKEN,
          distinct_id: "ann",
          $session_id: session,
          $snapshot_data: [{ type: 3, data: {}, timestamp: now }],
        },
      }),
  };
});

onEachDatabase("Session IDs sent in capitals", (it) => {
  it.effect("are stored in lowercase, and other session IDs as sent", () =>
    Effect.gen(function* () {
      const { fold, send } = yield* project;
      yield* send("/batch/", {
        api_key: TOKEN,
        batch: [UPPER, "Not-A-UUID"].map((session) => ({
          event: "visit",
          distinct_id: "ann",
          properties: { $session_id: session },
        })),
      });
      yield* fold;
      expect(
        yield* send("/api/projects/1/query/", {
          query: {
            kind: "HogQLQuery",
            query:
              "select $session_id, properties.$session_id from events order by $session_id",
          },
        }),
      ).toMatchObject({
        body: {
          results: [
            [LOWER, LOWER],
            ["Not-A-UUID", "Not-A-UUID"],
          ],
        },
      });
    }),
  );

  it.effect("are one recording, found and deleted in either form", () =>
    Effect.gen(function* () {
      const { api, bucket, fold, record } = yield* project;
      yield* record(UPPER);
      yield* record(LOWER);
      yield* fold;
      expect(bucket.objects.size).toBe(2);
      for (const key of bucket.objects.keys()) {
        expect(key).toContain(LOWER);
      }
      for (const asked of [LOWER, UPPER]) {
        const path = `session_recordings/${asked}/`;
        expect(yield* api(path)).toMatchObject({ body: { id: LOWER } });
        expect(yield* api(`${path}snapshots/`)).toMatchObject({
          body: { sources: [{ blob_key: "0" }, { blob_key: "1" }] },
        });
        const ids = encodeURIComponent(JSON.stringify([asked]));
        expect(
          yield* api(`session_recordings/?session_ids=${ids}`),
        ).toMatchObject({ body: { results: [{ id: LOWER }] } });
      }
      yield* api(`session_recordings/${UPPER}/`, "DELETE");
      expect(bucket.objects.size).toBe(0);
      expect((yield* api(`session_recordings/${LOWER}/`)).status).toBe(404);
    }),
  );
});
