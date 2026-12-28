import { expect } from "@effect/vitest";
import { Effect } from "effect";

import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { LISTABLE_ORDERS } from "../server/api/recording-order.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { personId, seedPerson } from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { seedRecording, START } from "../server/testing/recordings.ts";
import { Recordings } from "./recordings.ts";
import type { RecordingPage } from "./recordings.ts";

const EVERY: RecordingPage = {
  projectId: 1,
  now: "2026-12-20T12:00:00.000Z",
  from: null,
  to: null,
  personUuid: null,
  distinctIds: [],
  sessionIds: [],
  personFilters: [],
  pageFilters: [],
  anyOf: null,
  order: "start_time",
  direction: "DESC",
  after: null,
  limit: 100,
  offset: 0,
};

const contains = (key: string, value: string) => ({
  key,
  value,
  operator: "icontains" as const,
});

const visited = (
  operator: NonNullable<PersonPropertyFilter["operator"]>,
  value: string | readonly string[] = "",
) => ({ pageFilters: [{ key: "visited_page", operator, value }] });

const read = (page: Partial<RecordingPage>) =>
  Effect.flatMap(Recordings, (recordings) =>
    recordings.page({ ...EVERY, ...page }),
  );

const listed = (page: Partial<RecordingPage>) =>
  Effect.map(read(page), (rows) => rows.map(({ sessionId }) => sessionId));

const second = (at: number, millis = 0) =>
  `2026-12-10T10:00:${String(at).padStart(2, "0")}.${String(millis).padStart(3, "0")}Z`;

const seedMeasured = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* seedRecording("a", {
    start: second(1, 900),
    end: second(11, 100),
    days: 12,
    blocks: [
      { clicks: 2, keys: 1, mouse: 30, errors: 1, logs: 1, activeMs: 2500 },
      { clicks: 1, keys: 0, mouse: 9, warns: 1, activeMs: 1000 },
    ],
  });
  yield* seedRecording("b", { start: second(2), end: second(6), days: 11 });
  yield* seedRecording("B", { start: second(2), days: 13 });
  yield* seedRecording("c", {
    start: second(3),
    days: 11,
    blocks: [{ clicks: 1, mouse: 800 }],
  });
  yield* seedRecording("d", { start: second(4), blocks: [{ keys: 5 }] });
});

const ORDERS: Readonly<Record<RecordingPage["order"], readonly string[]>> = {
  start_time: ["d", "c", "b", "B", "a"],
  duration: ["a", "b", "d", "c", "B"],
  recording_ttl: ["d", "B", "a", "c", "b"],
  active_seconds: ["a", "d", "c", "b", "B"],
  inactive_seconds: ["a", "b", "d", "c", "B"],
  click_count: ["a", "c", "d", "b", "B"],
  keypress_count: ["d", "a", "c", "b", "B"],
  mouse_activity_count: ["c", "a", "d", "b", "B"],
  console_error_count: ["a", "d", "c", "b", "B"],
  activity_score: ["d", "a", "c", "b", "B"],
};

onEachDatabase("Recording pages", (it) => {
  it.effect("sort by every order, and continue after any row", () =>
    Effect.gen(function* () {
      yield* seedMeasured;
      for (const order of LISTABLE_ORDERS) {
        const names = ORDERS[order];
        const rows = yield* read({ order });
        expect(
          rows.map(({ sessionId }) => sessionId),
          order,
        ).toEqual(names);
        expect(yield* listed({ order, direction: "ASC" }), order).toEqual(
          names.toReversed(),
        );
        expect(yield* listed({ order, limit: 2, offset: 1 }), order).toEqual(
          names.slice(1, 3),
        );
        for (const [at, row] of rows.entries()) {
          const after = { value: row.orderValue, sessionId: row.sessionId };
          expect(yield* listed({ order, after }), order).toEqual(
            names.slice(at + 1),
          );
          expect(
            yield* listed({ order, after, direction: "ASC" }),
            order,
          ).toEqual(names.slice(0, at).toReversed());
        }
      }
    }),
  );

  it.effect("compute each order's value", () =>
    Effect.gen(function* () {
      yield* seedMeasured;
      const valueOf = (order: RecordingPage["order"], session = "a") =>
        Effect.map(
          read({ order, sessionIds: [session] }),
          (rows) => rows[0]?.orderValue,
        );
      expect(yield* valueOf("start_time")).toBe(
        Date.parse(second(1, 900)) * 1000,
      );
      expect(yield* valueOf("duration")).toBe(10);
      expect(yield* valueOf("recording_ttl")).toBe(2);
      expect(yield* valueOf("active_seconds")).toBe(3.5);
      expect(yield* valueOf("inactive_seconds")).toBe(6.5);
      expect(yield* valueOf("mouse_activity_count")).toBe(39);
      expect(yield* valueOf("activity_score")).toBe(16.35);
      expect(yield* valueOf("activity_score", "b")).toBe(0);
      expect(yield* valueOf("activity_score", "c")).toBe(0.12);
      expect(yield* valueOf("activity_score", "d")).toBe(100);
      const [row] = yield* read({ sessionIds: ["a"] });
      expect(row).toMatchObject({ distinctId: "someone", retentionDays: 12 });
    }),
  );

  it.effect("take cursors that fall between or far outside the rows", () =>
    Effect.gen(function* () {
      yield* seedMeasured;
      const micros = Date.parse(second(2)) * 1000;
      const cases = [
        ["start_time", micros + 0.5, "ASC", ["c", "d"]],
        ["start_time", micros + 1, "DESC", ["b", "B", "a"]],
        ["start_time", micros - 1, "ASC", ["B", "b", "c", "d"]],
        ["start_time", 1e20, "ASC", []],
        ["start_time", 1e20, "DESC", ["d", "c", "b", "B", "a"]],
        ["start_time", -1e20, "DESC", []],
        ["recording_ttl", 1.5, "ASC", ["a", "B", "d"]],
        ["recording_ttl", 1.5, "DESC", ["c", "b"]],
        ["recording_ttl", 2.000000000001, "ASC", ["B", "d"]],
        ["recording_ttl", 1e20, "ASC", []],
        ["duration", 4.5, "ASC", ["a"]],
        ["click_count", 1.5, "DESC", ["c", "d", "b", "B"]],
      ] as const;
      for (const [order, value, direction, names] of cases) {
        const after = { value, sessionId: "zz" };
        expect(
          yield* listed({ order, direction, after }),
          `${order} ${value} ${direction}`,
        ).toEqual(names);
      }
    }),
  );

  it.effect("leave out deleted, expired and other recordings", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* seedPerson(1, { ids: ["p1", "p1-too"] });
      yield* seedRecording("one", { distinctId: "p1" });
      yield* seedRecording("two", { distinctId: "p1-too", start: second(1) });
      yield* seedRecording("three", { distinctId: "é", start: second(2) });
      yield* seedRecording("gone", { distinctId: "p1" });
      yield* seedRecording("old", { days: 9 });
      yield* seedRecording("other", { project: 2, distinctId: "p1" });
      yield* portableSql(
        "insert into replay_erasures (project_id, session_id) values (1, 'gone'), (2, 'one')",
      );
      expect(yield* listed({})).toEqual(["three", "two", "one"]);
      expect(yield* listed({ order: "click_count" })).toEqual([
        "two",
        "three",
        "one",
      ]);
      expect(yield* listed({ now: "2026-12-19T00:00:00.000Z" })).toContain(
        "old",
      );
      expect(yield* listed({ from: second(1), to: second(1) })).toEqual([
        "two",
      ]);
      const personUuid = personId(1).toUpperCase();
      expect(yield* listed({ personUuid })).toEqual(["two", "one"]);
      expect(yield* listed({ personUuid, distinctIds: ["é"] })).toEqual([
        "three",
        "two",
        "one",
      ]);
      expect(yield* listed({ distinctIds: ["É", "p1"] })).toEqual([
        "two",
        "one",
      ]);
      const many = Array.from({ length: 300 }, (_none, index) => `no-${index}`);
      expect(yield* listed({ sessionIds: [...many, "two"] })).toEqual(["two"]);
    }),
  );

  it.effect("filter by the person's properties and the pages visited", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, {
        ids: ["p1"],
        properties: { email: "Ann@Shop.test", name: ["ÉMILE", 7] },
      });
      yield* seedPerson(2, {
        ids: ["p2"],
        properties: { name: null, other: "ann" },
      });
      yield* seedRecording("one", { distinctId: "p1" });
      yield* seedRecording("two", {
        distinctId: "p2",
        start: second(1),
        blocks: [{ url: "https://b.test/" }],
      });
      yield* seedRecording("three", {
        distinctId: "p3",
        start: second(2),
        blocks: [
          { url: "https://a.test/Ünï?q=1" },
          { url: "https://a.test/second" },
          {},
        ],
      });
      const cases = [
        [{ personFilters: [contains("email", "ann")] }, ["one"]],
        [{ personFilters: [contains("name", "émile")] }, ["one"]],
        [{ personFilters: [contains("name", "null")] }, []],
        [visited("icontains", "ÜNÏ"), ["three"]],
        [visited("icontains", "SECOND"), ["three"]],
        [visited("icontains", ["b.test", "second"]), ["three", "two"]],
        [visited("not_icontains", "SECOND"), ["two", "one"]],
        [visited("exact", "https://b.test/"), ["two"]],
        [visited("is_not", "https://b.test/"), ["three", "one"]],
        [visited("regex", "a.test/s.+d$"), ["three"]],
        [visited("is_set"), ["three", "two"]],
        [visited("is_not_set"), ["one"]],
        [
          {
            pageFilters: [
              contains("visited_page", "ünï"),
              contains("visited_page", "second"),
            ],
          },
          ["three"],
        ],
        [
          {
            personFilters: [contains("email", "ann")],
            pageFilters: [contains("visited_page", "second")],
          },
          [],
        ],
      ] as const;
      for (const [filters, names] of cases) {
        const name = JSON.stringify(filters);
        expect(yield* listed(filters), name).toEqual(names);
        expect(
          yield* listed({
            ...filters,
            order: "click_count",
            direction: "ASC",
          }),
          name,
        ).toEqual(
          ["one", "three", "two"].filter((each) =>
            names.some((found) => found === each),
          ),
        );
      }
    }),
  );

  it.effect("take many page filters at once", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedRecording("one", { blocks: [{ url: "https://a.test/one" }] });
      yield* seedRecording("two", {
        start: second(1),
        blocks: [
          { url: "https://a.test/two" },
          { url: "https://b.test/" },
          { url: "https://c.test/" },
        ],
      });
      const many = Array.from({ length: 30 }, () =>
        contains("visited_page", "a.test"),
      );
      const last = contains("visited_page", "b.test");
      const left = { ...last, operator: "not_icontains" as const };
      for (const order of ["start_time", "click_count"] as const) {
        expect(yield* listed({ order, pageFilters: many }), order).toEqual([
          "two",
          "one",
        ]);
        expect(
          yield* listed({ order, pageFilters: [...many, last] }),
          order,
        ).toEqual(["two"]);
        expect(
          yield* listed({ order, pageFilters: [...many, left] }),
          order,
        ).toEqual(["one"]);
      }
    }),
  );

  it.effect("never filter by a person from another project", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* seedPerson(1, { ids: ["crossed"] });
      yield* seedPerson(2, {
        project: 2,
        properties: { email: "theirs@shop.test" },
      });
      yield* portableSql(
        `update person_distinct_ids set person_id = '${personId(2)}' where distinct_id = 'crossed'`,
      );
      yield* seedRecording("ours", { distinctId: "crossed" });
      for (const order of ["start_time", "click_count"] as const) {
        const filtered = (operator: "icontains" | "not_icontains") =>
          listed({
            order,
            personFilters: [{ key: "email", value: "theirs", operator }],
          });
        expect(yield* filtered("icontains"), order).toEqual([]);
        expect(yield* filtered("not_icontains"), order).toEqual(["ours"]);
      }
    }),
  );

  it.effect("treat a session without a person as one with no properties", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, {
        ids: ["staff"],
        properties: { email: "x@Corp.test" },
      });
      yield* seedPerson(2, {
        ids: ["user"],
        properties: { email: "y@z.test" },
      });
      yield* seedRecording("staff", { distinctId: "staff" });
      yield* seedRecording("user", { distinctId: "user", start: second(1) });
      yield* seedRecording("anon", { distinctId: "anon", start: second(2) });
      const filter = { key: "email", value: "@corp.test" };
      const outside = [{ ...filter, operator: "not_icontains" as const }];
      const inside = [{ ...filter, operator: "icontains" as const }];
      expect(yield* listed({ personFilters: outside })).toEqual([
        "anon",
        "user",
      ]);
      expect(yield* listed({ personFilters: inside })).toEqual(["staff"]);
      expect(
        yield* listed({ personFilters: outside, limit: 1, offset: 1 }),
      ).toEqual(["user"]);
    }),
  );

  it.effect("find matches behind more rows than one read returns", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, { ids: ["e1", "e2"], properties: { name: "ÉVE" } });
      yield* seedRecording("first", { distinctId: "e1", days: 31 });
      yield* seedRecording("last", {
        distinctId: "e2",
        start: "2026-12-11T00:00:00.000Z",
        days: 60,
      });
      yield* portableSql(`insert into session_recordings
        (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
        with recursive numbers(at) as (select 1
          union all select at + 1 from numbers where at < 1300)
        select 1, 'bulk-' || at, 'ève', '${START}', '${START}', '${START}' from numbers`);
      for (const order of [
        "start_time",
        "recording_ttl",
        "duration",
      ] as const) {
        const page = {
          order,
          personFilters: [{ key: "name", value: "éve", operator: "icontains" }],
        } as const;
        expect(yield* listed(page), order).toEqual(["last", "first"]);
        expect(yield* listed({ ...page, limit: 1, offset: 1 }), order).toEqual([
          "first",
        ]);
      }
    }),
  );
});
