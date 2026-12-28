import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { QuerySlots } from "../query-slots/query-slots.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { clockOf, UTC_CLOCK } from "./clock.ts";
import { EventCounts } from "./event-counts.ts";
import type { CountRequest } from "./event-counts.ts";

const DAY_MS = 86_400_000;
const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
const at = (daysAgo: number, hour = 0) =>
  new Date(today - daysAgo * DAY_MS + hour * 3_600_000).toISOString();
const day = (daysAgo: number) => at(daysAgo).slice(0, 10);

const add = (projectId: number, hour: string, event: string, count: number) =>
  portableSql(`insert into event_counts (project_id, hour, event, count)
    values (${projectId}, '${hour}', '${event}', ${count})`);

const request = (fields: Partial<CountRequest> = {}): CountRequest => ({
  projectId: 1,
  since: at(7),
  event: undefined,
  clock: UTC_CLOCK,
  ...fields,
});

const counted = (
  by: "day" | "event" | "total",
  fields?: Partial<CountRequest>,
) =>
  Effect.gen(function* () {
    const counts = yield* EventCounts;
    const slots = yield* QuerySlots;
    return yield* slots.within("sql", 1, counts.since(by, request(fields)));
  });

const rows = (...results: readonly (readonly [string, number])[]) => ({
  _tag: "Counted",
  rows: results.map(([key, count]) => ({ key, count })),
});

const inRange = (range: { lower?: string; upper?: string }) =>
  Effect.flatMap(EventCounts, (counts) => counts.inRange(1, range));

onEachDatabase("EventCounts", (it) => {
  it.effect("counts a project's events by day, by event and in total", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* add(1, at(1, 1), "visit", 4);
      yield* add(1, at(1, 2), "signup", 2);
      yield* add(1, at(2, 23), "visit", 4);
      yield* add(1, at(2, 5), "undone", 3);
      yield* add(1, at(2, 6), "undone", -3);
      yield* add(1, at(7), "signup", 1);
      yield* add(1, at(8, 23), "signup", 50);
      yield* add(2, at(1), "visit", 100);
      expect(yield* counted("day")).toEqual(
        rows([day(7), 1], [day(2), 4], [day(1), 6]),
      );
      expect(yield* counted("event")).toEqual(
        rows(["visit", 8], ["signup", 3]),
      );
      expect(yield* counted("total")).toEqual(rows(["total", 11]));
      expect(yield* counted("total", { event: "signup" })).toEqual(
        rows(["total", 3]),
      );
      expect(yield* counted("total", { event: "none" })).toEqual(
        rows(["total", 0]),
      );
    }),
  );

  it.effect("counts days on another clock, across its changes", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* add(1, at(5, 4), "visit", 1);
      yield* add(1, at(5, 5), "visit", 2);
      yield* add(1, at(3, 3), "visit", 4);
      yield* add(1, at(3, 4), "visit", 8);
      const changing = {
        seconds: -5 * 3600,
        changes: [
          { at: at(4, 7), seconds: -4 * 3600 },
          { at: at(2, 6), seconds: -5 * 3600 },
        ],
      };
      expect(yield* counted("day", { clock: changing })).toEqual(
        rows([day(6), 1], [day(5), 2], [day(4), 4], [day(3), 8]),
      );
      yield* add(1, at(1, 4), "visit", 16);
      yield* add(1, at(1, 5), "visit", 32);
      expect(yield* counted("day", { clock: changing })).toEqual(
        rows(
          [day(6), 1],
          [day(5), 2],
          [day(4), 4],
          [day(3), 8],
          [day(2), 16],
          [day(1), 32],
        ),
      );
    }),
  );

  it.effect("counts events dated past a clock change still to come", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* add(1, "2026-03-29T21:00:00.000Z", "visit", 1);
      yield* add(1, "2026-03-29T22:00:00.000Z", "visit", 2);
      const since = "2026-03-27T23:00:00.000Z";
      const clock = clockOf(
        "Europe/Berlin",
        Date.parse(since),
        Date.parse("2026-03-28T23:50:00.000Z"),
      );
      expect(yield* counted("day", { since, clock })).toEqual(
        rows(["2026-03-29", 1], ["2026-03-30", 2]),
      );
    }),
  );

  it.effect("lists the ten largest events, ties by name", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* Effect.forEach("lkjihgfedcba", (name) =>
        add(1, at(1), name, name === "l" ? 9 : 1),
      );
      expect(yield* counted("event")).toEqual(
        rows(
          ["l", 9],
          ...Array.from("abcdefghi", (name) => [name, 1] as const),
        ),
      );
    }),
  );

  it.effect("won't answer from counts that still hold erased events", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* add(1, at(1), "visit", 4);
      expect(yield* counted("total", { since: at(364) })).toMatchObject({
        _tag: "Counted",
      });
      expect(yield* counted("total", { since: at(4000) })).toMatchObject({
        _tag: "Erased",
      });
      yield* portableSql(
        `insert into basin_retention (project_id, expired_before) values (1, '${at(3)}')`,
      );
      expect(yield* counted("total", { since: at(3) })).toMatchObject({
        _tag: "Counted",
      });
      expect(yield* counted("total", { since: at(4) })).toMatchObject({
        _tag: "Erased",
      });
      yield* portableSql(
        `insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
          values (1, 'ann', '${at(1)}')`,
      );
      expect(yield* counted("total", { since: at(3) })).toMatchObject({
        _tag: "Erased",
      });
    }),
  );

  it.effect("has no counts for a project that is gone or being deleted", () =>
    Effect.gen(function* () {
      expect(yield* counted("total")).toEqual({ _tag: "ProjectUnavailable" });
      yield* addProject("phc_a");
      yield* portableSql(`update projects set deleting_at = '${at(0)}'`);
      expect(yield* counted("total")).toEqual({ _tag: "ProjectUnavailable" });
    }),
  );

  it.effect("counts whole UTC days inside the project's retention", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* portableSql(
        "update projects set event_retention_days = 30 where id = 1",
      );
      yield* add(1, at(31), "visit", 1000);
      yield* add(1, at(30), "visit", 100);
      yield* add(1, at(5), "visit", 10);
      yield* add(1, at(4, 23), "visit", 3);
      yield* add(1, at(3), "visit", 1);
      yield* add(2, at(5), "visit", 7);
      expect(yield* inRange({})).toBe(114);
      expect(yield* inRange({ lower: at(60) })).toBe(114);
      expect(yield* inRange({ lower: at(4, 20) })).toBe(4);
      expect(yield* inRange({ upper: at(4) })).toBe(113);
      expect(yield* inRange({ lower: at(4, 1), upper: at(4, 2) })).toBe(3);
      expect(yield* inRange({ lower: at(2) })).toBe(0);
    }),
  );
});
