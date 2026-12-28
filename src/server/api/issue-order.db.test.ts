import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const TOKEN = "phc_a";
const KEY = "phx_test_key";

const Names = Schema.Struct({
  results: Schema.Array(Schema.Struct({ name: Schema.String })),
});

onEachDatabase("The list of issues", (it) => {
  it.effect(
    "starts with the issue made last, whenever its errors happened",
    () =>
      Effect.gen(function* () {
        yield* addProject(TOKEN);
        yield* addKey(KEY);
        const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
        for (const [type, day] of [
          ["MadeFirst", 6],
          ["MadeLast", 5],
          ["MadeFirst", 7],
        ] as const) {
          yield* Effect.sleep("5 millis");
          yield* api.call("/batch/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              api_key: TOKEN,
              batch: [
                {
                  event: "$exception",
                  distinct_id: "ann",
                  timestamp: `2026-12-0${day}T12:00:00.000Z`,
                  properties: {
                    $exception_list: [{ type, value: "boom" }],
                    $exception_fingerprint: type,
                  },
                },
              ],
            }),
          });
          yield* api.fold;
        }
        const { body } = yield* api.call(
          "/api/projects/1/error_tracking/issues/",
          {
            headers: { authorization: `Bearer ${KEY}` },
          },
        );
        const { results } = yield* Schema.decodeUnknownEffect(Names)(body);
        expect(results.map(({ name }) => name)).toEqual([
          "MadeLast",
          "MadeFirst",
        ]);
      }),
  );
});
