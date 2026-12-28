import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const HOUR = 3_600_000;
const START = Math.floor(Date.now() / HOUR) * HOUR;
const hoursAgo = (hours: number) => new Date(START - hours * HOUR);

const Instant = Schema.NullOr(Schema.DateFromString);
const decodePeople = Schema.decodeUnknownEffect(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        uuid: Schema.String,
        distinct_ids: Schema.Array(Schema.String),
        properties: Schema.Record(Schema.String, Schema.Unknown),
        created_at: Instant,
        last_seen_at: Instant,
      }),
    ),
  }),
);
const decodeRows = Schema.decodeUnknownEffect(
  Schema.Struct({ results: Schema.Array(Schema.Array(Schema.Unknown)) }),
);

type Sent = readonly [
  event: string,
  distinctId: string,
  hours: number,
  properties?: Readonly<Record<string, unknown>>,
];

const openProject = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* addKey("phx_k");
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const read = (path: string, body?: unknown) =>
    Effect.gen(function* () {
      const answer = yield* api.call(`/api/projects/1/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer phx_k" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body;
    });
  return {
    send: (...batch: readonly Sent[]) =>
      Effect.gen(function* () {
        const { status } = yield* api.call("/batch/", {
          method: "POST",
          body: JSON.stringify({
            api_key: "phc_a",
            batch: batch.map(([event, distinct_id, hours, properties]) => ({
              event,
              distinct_id,
              timestamp: hoursAgo(hours).toISOString(),
              properties: properties ?? {},
            })),
          }),
        });
        expect(status).toBe(200);
        yield* api.fold;
      }),
    people: Effect.gen(function* () {
      const { results } = yield* decodePeople(yield* read("persons/"));
      return results
        .map(({ uuid, distinct_ids, properties, created_at, last_seen_at }) => {
          const { $creator_event_uuid: _creator, ...rest } = properties;
          return {
            uuid,
            distinct_ids: distinct_ids.toSorted(),
            properties: rest,
            created_at,
            last_seen_at,
          };
        })
        .toSorted((left, right) =>
          String(left.distinct_ids).localeCompare(String(right.distinct_ids)),
        );
    }),
    groupTypes: read("groups_types/"),
    sql: (query: string) =>
      Effect.gen(function* () {
        const answer = yield* read("query/", {
          query: { kind: "HogQLQuery", query },
        });
        return (yield* decodeRows(answer)).results;
      }),
  };
});

onEachDatabase("An AI event", (it) => {
  it.effect("makes no person and no group type, whatever its name", () =>
    Effect.gen(function* () {
      const { send, people, groupTypes, sql } = yield* openProject;
      const properties = {
        $set: { plan: "pro" },
        $set_once: { source: "ads" },
        $groups: { company: "acme" },
      };
      yield* send(
        ["$ai_generation", "a", 3, properties],
        ["$ai_trace", "b", 3, properties],
        ["$ai_made_up", "c", 3, properties],
        ["$ai_", "d", 3, properties],
      );
      expect(yield* people).toEqual([]);
      expect(yield* groupTypes).toEqual([]);
      expect(
        yield* sql("select count(), count(distinct person_id) from events"),
      ).toEqual([[4, 4]]);

      yield* send(["ai_generation", "e", 3], ["$ai", "f", 3]);
      expect((yield* people).map(({ distinct_ids }) => distinct_ids)).toEqual([
        ["e"],
        ["f"],
      ]);
    }),
  );

  it.effect("has its cost in SQL", () =>
    Effect.gen(function* () {
      const { send, sql } = yield* openProject;
      const used = {
        $ai_model: "gpt-4o",
        $ai_provider: "openai",
        $ai_input_tokens: 1000,
        $ai_output_tokens: 100,
      };
      yield* send(
        ["$ai_generation", "ann", 3, used],
        ["$ai_generation", "ann", 2, { ...used, $ai_total_cost_usd: 7 }],
      );
      expect(
        yield* sql(
          "select toFloat(properties.$ai_total_cost_usd) from events order by timestamp",
        ),
      ).toEqual([[0.0035], [7]]);
    }),
  );

  it.effect("leaves the person it belongs to as they are", () =>
    Effect.gen(function* () {
      const { send, people, sql } = yield* openProject;
      yield* send(["visit", "ann", 5, { $set: { plan: "free" } }]);
      const before = yield* people;
      expect(before).toMatchObject([
        {
          distinct_ids: ["ann"],
          properties: { plan: "free" },
          created_at: hoursAgo(5),
          last_seen_at: hoursAgo(5),
        },
      ]);
      yield* send(
        ["$ai_generation", "ann", 8],
        [
          "$ai_generation",
          "ann",
          1,
          {
            $set: { plan: "pro" },
            $set_once: { source: "ads" },
            $unset: ["plan"],
          },
        ],
      );
      expect(yield* people).toEqual(before);
      expect(
        yield* sql(
          `select event, count() from events where person_id = '${before[0]?.uuid}' group by event order by event`,
        ),
      ).toEqual([
        ["$ai_generation", 2],
        ["visit", 1],
      ]);
    }),
  );

  it.effect("is found by a group type that other events made", () =>
    Effect.gen(function* () {
      const { send, groupTypes, sql } = yield* openProject;
      yield* send(["visit", "ann", 5, { $groups: { company: "acme" } }]);
      yield* send([
        "$ai_generation",
        "bot",
        3,
        { $groups: { company: "acme", team: "blue" } },
      ]);
      expect(yield* groupTypes).toMatchObject([
        { group_type: "company", group_type_index: 0 },
      ]);
      expect(
        yield* sql(
          "select distinct_id from events where $group_0 = 'acme' order by distinct_id",
        ),
      ).toEqual([["ann"], ["bot"]]);
    }),
  );

  it.effect("goes to the person that a later $identify gives its ID to", () =>
    Effect.gen(function* () {
      const { send, people, sql } = yield* openProject;
      yield* send(["visit", "known-1", 5], ["visit", "anon-2", 5]);
      yield* send(
        ["$ai_generation", "anon-1", 8],
        ["$ai_generation", "known-2", 8],
        ["$ai_generation", "anon-3", 8],
        ["$ai_generation", "known-3", 8],
      );
      yield* send(
        ["$identify", "known-1", 2, { $anon_distinct_id: "anon-1" }],
        ["$identify", "known-2", 2, { $anon_distinct_id: "anon-2" }],
        ["$identify", "known-3", 2, { $anon_distinct_id: "anon-3" }],
      );
      const after = yield* people;
      expect(after).toMatchObject([
        { distinct_ids: ["anon-1", "known-1"], created_at: hoursAgo(5) },
        { distinct_ids: ["anon-2", "known-2"], created_at: hoursAgo(5) },
        { distinct_ids: ["anon-3", "known-3"], created_at: hoursAgo(2) },
      ]);
      const [first, second, third] = after.map(({ uuid }) => uuid);
      expect(
        yield* sql(
          "select distinct_id, person_id from events where event = '$ai_generation' order by distinct_id",
        ),
      ).toEqual([
        ["anon-1", first],
        ["anon-3", third],
        ["known-2", second],
        ["known-3", third],
      ]);
    }),
  );

  it.effect("doesn't count as the first time that a person was seen", () =>
    Effect.gen(function* () {
      const { send, people, sql } = yield* openProject;
      yield* send(["$ai_generation", "ann", 8, { $set: { plan: "pro" } }]);
      yield* send(["visit", "ann", 3]);
      yield* send(["$ai_generation", "bob", 8], ["visit", "bob", 2]);
      expect(yield* people).toMatchObject([
        {
          distinct_ids: ["ann"],
          properties: {},
          created_at: hoursAgo(3),
          last_seen_at: hoursAgo(3),
        },
        {
          distinct_ids: ["bob"],
          created_at: hoursAgo(2),
          last_seen_at: hoursAgo(2),
        },
      ]);
      expect(
        yield* sql("select count(), count(distinct person_id) from events"),
      ).toEqual([[4, 2]]);
    }),
  );
});
