import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import { capturedProject } from "../testing/captured-project.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";

const DAY = 86_400_000;
const MIDNIGHT = Math.floor(Date.now() / DAY) * DAY - DAY;
const BEFORE = new Date(MIDNIGHT - 10_000).toISOString();
const AFTER = new Date(MIDNIGHT + 5000).toISOString();
const UUID = "0193f6d2-7c1e-7000-8000-00000000c0de";

const hourly = (event: string) => ({
  kind: "TrendsQuery",
  series: [{ kind: "EventsNode", event }],
  dateRange: { date_from: "-7d", explicitDate: true },
  interval: "day",
  modifiers: { convertToProjectTimezone: false },
  trendsFilter: { display: "BoldNumber" },
});

const each = (count: number) => ({
  chart: [{ aggregated_value: count }],
  sql: [
    ["$exception", count],
    ["visit", count],
  ],
  issues: { results: [{ aggregations: { occurrences: count } }] },
  occurrences: [{ occurrences: count }],
});

const upgrade = (plan: string, timestamp: string, uuid?: string) => [
  {
    event: "upgrade",
    distinct_id: "ana",
    timestamp,
    properties: { $set: { plan } },
    ...(uuid !== undefined && { uuid }),
  },
  {
    event: "$groupidentify",
    distinct_id: "ana",
    timestamp,
    properties: {
      $group_type: "org",
      $group_key: "acme",
      $group_set: { plan },
    },
    ...(uuid !== undefined && { uuid }),
  },
];

onEachDatabase("An event that is captured", (it) => {
  it.effect(
    "changes no people when it's older than the project keeps events, also before the first cleanup",
    () =>
      Effect.gen(function* () {
        const { people, send, sql } = yield* capturedProject;
        yield* send(
          { event: "visit", distinct_id: "ana" },
          { event: "visit", distinct_id: "anon" },
        );
        yield* send({
          event: "$identify",
          distinct_id: "ana",
          timestamp: "2010-01-01T00:00:00.000Z",
          properties: { $anon_distinct_id: "anon", $set: { plan: "old" } },
        });
        expect(yield* people).toEqual([
          { ids: ["ana"], properties: {} },
          { ids: ["anon"], properties: {} },
        ]);
        expect(
          yield* sql("select event, count() from events group by event"),
        ).toEqual([["visit", 2]]);
      }),
  );

  it.effect(
    "counts once per UTC day in charts, issues and SQL, however often it's sent",
    () =>
      Effect.gen(function* () {
        const { query, read, send, sql } = yield* capturedProject;
        const visit = { event: "visit", distinct_id: "ana", uuid: UUID };
        const thrown = {
          event: "$exception",
          distinct_id: "ana",
          uuid: UUID,
          properties: {
            $exception_list: [{ type: "TypeError", value: "broke" }],
          },
        };
        const counts = Effect.gen(function* () {
          return {
            chart: yield* query(hourly("visit")),
            sql: yield* sql(
              "select event, count() from events group by event order by event",
            ),
            issues: yield* read("error_tracking/query/issues/", {}),
            occurrences: yield* portableSql(
              "select cast(occurrences as integer) as occurrences from error_issues",
            ),
          };
        });
        for (const [timestamp, count] of [
          [BEFORE, 1],
          [BEFORE, 1],
          [AFTER, 2],
          [AFTER, 2],
          [BEFORE, 2],
        ] as const) {
          yield* send({ ...visit, timestamp }, { ...thrown, timestamp });
          expect(yield* counts).toMatchObject(each(count));
        }
        yield* send({ event: "signup", distinct_id: "bob" });
        yield* read("persons/bulk_delete/", {
          distinct_ids: ["bob"],
          delete_events: true,
        });
        expect(yield* counts).toMatchObject(each(2));
      }),
  );

  it.effect(
    "changes people and groups once when it's sent again on another day",
    () =>
      Effect.gen(function* () {
        const { people, read, send } = yield* capturedProject;
        yield* send(...upgrade("free", BEFORE, UUID));
        yield* send(...upgrade("pro", AFTER));
        yield* send(...upgrade("free", AFTER, UUID));
        expect(yield* people).toEqual([
          { ids: ["ana"], properties: { plan: "pro" } },
        ]);
        expect(
          yield* read("groups/find/?group_type_index=0&group_key=acme"),
        ).toMatchObject({ group_properties: { plan: "pro" } });
      }),
  );

  for (const deleteEvents of [true, false]) {
    it.effect(
      `doesn't bring back a deleted person when it's sent again on another day${deleteEvents ? ", and stays deleted" : ""}`,
      () =>
        Effect.gen(function* () {
          const { people, read, send, sql } = yield* capturedProject;
          const signup = {
            event: "signup",
            distinct_id: "ana",
            uuid: UUID,
            properties: { $set: { email: "ana@shop.test" } },
          };
          yield* send({ ...signup, timestamp: BEFORE });
          yield* read("persons/bulk_delete/", {
            distinct_ids: ["ana"],
            delete_events: deleteEvents,
          });
          yield* send({ ...signup, timestamp: AFTER });
          expect(yield* people).toEqual([]);
          expect(yield* sql("select count() from events")).toEqual([
            [deleteEvents ? 0 : 2],
          ]);
        }),
    );
  }

  it.effect(
    "counts once when it's sent again days later, also with an old date",
    () =>
      Effect.gen(function* () {
        const { send } = yield* capturedProject;
        const visit = {
          event: "visit",
          distinct_id: "ana",
          uuid: UUID,
          timestamp: "2024-02-03T04:05:06.000Z",
        };
        const counted = portableSql(
          "select cast(sum(count) as integer) as visits from event_counts",
        );
        const weekLater = Effect.gen(function* () {
          yield* portableSql(
            `insert into basin_receipt_window (id, current_slot, rotated_at)
              values (1, 0, '${new Date(Date.now() - 7 * DAY - 1000).toISOString()}')
              on conflict (id) do update set rotated_at = excluded.rotated_at`,
          );
          const fold = yield* Fold;
          expect(
            yield* fold.apply({ _tag: "RotateReceipts", behind: false }),
          ).toBe(true);
        });
        yield* send(visit);
        yield* weekLater;
        yield* send(visit);
        expect(yield* counted).toEqual([{ visits: 1 }]);
        yield* weekLater;
        yield* send(visit);
        expect(yield* counted).toEqual([{ visits: 2 }]);
      }),
  );
});
