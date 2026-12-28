import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";
import { bucketReplayStore } from "./replay-store.ts";

const event = (index: number, name: string, properties: object = {}) => ({
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: name,
  distinct_id: "u",
  timestamp: new Date().toISOString(),
  properties,
});

const folded = (batch: readonly object[]) =>
  Effect.gen(function* () {
    yield* addProject("phc_a");
    const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
    const { status } = yield* api.call("/batch/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: "phc_a", batch }),
    });
    expect(status).toBe(200);
    yield* api.fold;
    return yield* portableSql(
      "select event, cast(count as integer) as count from event_counts",
    );
  });

const longIdEvent = (
  index: number,
  name: string,
  id: string,
  source?: readonly [key: string, id: string],
) =>
  `{"uuid":"${event(index, name).uuid}","event":"${name}","distinct_id":${id},"properties":{${source === undefined ? "" : `"${source[0]}":${source[1]}`}}}`;

const mergedIds = (id: string) =>
  portableSql(
    `select distinct_id from person_distinct_ids where person_id in (select person_id from person_distinct_ids where distinct_id = '${id}') order by distinct_id`,
  );

onEachDatabase("The fold of odd events", (it) => {
  it.effect("counts odd names, an all-zero uuid and a very long message", () =>
    Effect.gen(function* () {
      const counts = yield* folded([
        event(1, "   "),
        event(2, "$recording_info"),
        event(3, "é".repeat(1700)),
        {
          ...event(4, "zeros"),
          uuid: "00000000-0000-0000-0000-000000000000",
        },
        event(5, "$exception", {
          $exception_list: [{ type: "X", value: "a".repeat(900_000) }],
        }),
      ]);
      expect(counts).toHaveLength(5);
      expect(counts).toEqual(
        expect.arrayContaining(
          [
            "   ",
            "$recording_info",
            "é".repeat(200),
            "zeros",
            "$exception",
          ].map((name) => ({ event: name, count: 1 })),
        ),
      );
      expect(
        yield* portableSql(
          "select length(description) as length from error_issues",
        ),
      ).toEqual([{ length: 10_000 }]);
    }),
  );

  it.effect("merges the right people when their IDs are long numbers", () =>
    Effect.gen(function* () {
      const batch = [
        longIdEvent(1, "seen", "9007199254740993"),
        longIdEvent(2, "seen", "9007199254740992"),
        longIdEvent(3, "$identify", '"ann"', [
          "$anon_distinct_id",
          "9007199254740993",
        ]),
        longIdEvent(4, "seen", "9007199254740995"),
        longIdEvent(5, "seen", "9007199254740996"),
        longIdEvent(6, "$create_alias", '"bob"', ["alias", "9007199254740995"]),
      ];
      yield* addProject("phc_a");
      const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
      const { status } = yield* api.call("/batch/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"api_key":"phc_a","batch":[${batch.join(",")}]}`,
      });
      expect(status).toBe(200);
      yield* api.fold;
      expect(yield* mergedIds("ann")).toEqual([
        { distinct_id: "9007199254740993" },
        { distinct_id: "ann" },
      ]);
      expect(yield* mergedIds("bob")).toEqual([
        { distinct_id: "9007199254740995" },
        { distinct_id: "bob" },
      ]);
    }),
  );

  it.effect("merges nobody for an $identify with a long anonymous ID", () =>
    Effect.gen(function* () {
      const counts = yield* folded([
        event(1, "$identify", { $anon_distinct_id: "a".repeat(5000) }),
      ]);
      expect(counts).toEqual([{ event: "$identify", count: 1 }]);
      expect(
        yield* portableSql("select distinct_id from person_distinct_ids"),
      ).toEqual([{ distinct_id: "u" }]);
    }),
  );
});
