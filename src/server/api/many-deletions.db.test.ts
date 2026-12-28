import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const TOKEN = "phc_many_deletions";
const KEY = "phx_many_deletions";
const MOST_PEOPLE_A_CALL = 1000;
const TEST_TIMEOUT_MS = 120_000;

const deleting = (people: number) =>
  Effect.gen(function* () {
    yield* addProject(TOKEN);
    yield* addKey(KEY);
    const { call, fold } = yield* foldedApi(bucketReplayStore(memoryBucket()));
    const post = (path: string, body: unknown) =>
      call(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const ids = Array.from({ length: people }, () => crypto.randomUUID());
    const sent = yield* post("/batch/", {
      api_key: TOKEN,
      batch: [...ids, "kept"].map((distinct_id) => ({
        event: "visit",
        distinct_id,
      })),
    });
    expect(sent.status).toBe(200);
    yield* fold;
    const select = (query: string) =>
      post("/api/projects/1/query/", { query: { kind: "HogQLQuery", query } });
    expect((yield* select("select count() from events")).body).toMatchObject({
      results: [[people + 1]],
    });
    const deleted = yield* post("/api/projects/1/persons/bulk_delete/", {
      distinct_ids: ids,
      delete_events: true,
    });
    expect(deleted.status).toBe(202);
    return select;
  });

onEachDatabase("Events after many people are deleted at once", (it) => {
  it.effect(
    "can be read at once, without the deleted ones",
    () =>
      Effect.gen(function* () {
        const select = yield* deleting(MOST_PEOPLE_A_CALL);
        const { status, body } = yield* select(
          "select distinct_id from events",
        );
        expect(status, JSON.stringify(body)).toBe(200);
        expect(body).toMatchObject({ results: [["kept"]] });
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "can be counted by person",
    () =>
      Effect.gen(function* () {
        const select = yield* deleting(600);
        const { status, body } = yield* select(
          "select count(distinct person_id), count() from events",
        );
        expect(status, JSON.stringify(body)).toBe(200);
        expect(body).toMatchObject({ results: [[1, 1]] });
      }),
    TEST_TIMEOUT_MS,
  );
});
