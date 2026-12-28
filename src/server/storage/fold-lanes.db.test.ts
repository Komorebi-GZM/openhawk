import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import type { FoldPage } from "../../fold/page.ts";
import {
  call,
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import {
  clickAt,
  counted,
  FLOOD,
  flood,
  foldedState,
  foldRun,
  historyOf,
  lakeOf,
  numbers,
  openLanes,
  randomFrom,
  SMALL,
  small,
  strictly,
  threeProjects,
  untilFolded,
} from "../testing/lane-history.ts";
import type { Fate } from "../testing/lane-history.ts";
import { signedIn } from "../testing/users.ts";
import type { StreamRecord } from "./stream-record.ts";

const LONG_TEST_MS = 600_000;

const inSnapshots = (rows: readonly StreamRecord[], size: number) =>
  Array.from({ length: Math.ceil(rows.length / size) }, (_item, index) =>
    rows.slice(index * size, (index + 1) * size),
  );

const afresh = Effect.gen(function* () {
  yield* (yield* TestDatabase).empty;
  yield* threeProjects;
});

const eventsOnce = (rows: readonly StreamRecord[]) => {
  const counts = new Map<number, Set<string>>();
  for (const row of rows) {
    if (row.kind === "event") {
      const seen = counts.get(row.project_id) ?? new Set();
      counts.set(row.project_id, seen.add(row.uuid));
    }
  }
  return [...counts]
    .map(([project, { size }]) => ({ project, count: size }))
    .toSorted((left, right) => left.project - right.project);
};

const isLate = (projectId: number) =>
  Effect.map(
    call(
      `/api/projects/${projectId}/processing/`,
      { method: "GET" },
      { user: signedIn("viewer") },
    ),
    ({ body }) => body,
  );

onEachDatabase("a flooding project's own lane", (it) => {
  it.effect.each([1, 2])(
    "ends with the same rows as folding strictly in order, history %i",
    (seed) =>
      Effect.gen(function* () {
        const rows = historyOf(seed, 100);
        const lake = yield* lakeOf(inSnapshots(rows, 35));
        yield* afresh;
        const boundaries = yield* untilFolded(lake, strictly);
        const expected = yield* foldedState;
        expect(numbers(yield* counted)).toEqual(eventsOnce(rows));
        let openings = 0;
        for (let boundary = 0; boundary < boundaries; boundary += 1) {
          const next = randomFrom(seed * 1000 + boundary + 1);
          let opened = 0;
          yield* afresh;
          for (let page = 0; page < boundary; page += 1) {
            yield* foldRun(lake, 1);
          }
          const fate = ({ opens = [] }: FoldPage): Fate => {
            opened += opens.length;
            const drawn = next(6);
            if (drawn === 0) {
              return "stopped before";
            }
            return drawn === 1 ? "stopped after" : "done";
          };
          yield* foldRun(lake, 2, fate);
          yield* untilFolded(lake, () => 2 + next(9), fate);
          expect(yield* foldedState, `boundary ${boundary}`).toEqual(expected);
          openings += Math.min(opened, 1);
        }
        expect(openings).toBeGreaterThan(boundaries / 2);
      }),
    LONG_TEST_MS,
  );

  it.effect.each(["stopped before", "stopped after"] as const)(
    "loses and repeats nothing when a run is %s any one commit",
    (cut) =>
      Effect.gen(function* () {
        const rows = historyOf(7, 80);
        const lake = yield* lakeOf(inSnapshots(rows, 50));
        yield* afresh;
        yield* untilFolded(lake, strictly);
        const expected = yield* foldedState;
        let commits = 1;
        for (let stopAt = 0; stopAt < commits; stopAt += 1) {
          let commit = -1;
          yield* afresh;
          yield* untilFolded(
            lake,
            () => 6,
            () => {
              commit += 1;
              return commit === stopAt ? cut : "done";
            },
          );
          commits = commit + 1;
          expect(yield* foldedState, `commit ${stopAt}`).toEqual(expected);
        }
        expect(commits).toBeGreaterThan(20);
      }),
    LONG_TEST_MS,
  );

  it.effect("lets a small project's event in during the first run", () =>
    Effect.gen(function* () {
      yield* threeProjects;
      const lake = yield* lakeOf([flood(200), [...flood(40, 200), small(0)]]);
      yield* foldRun(lake, 10);
      expect(numbers(yield* counted)).toContainEqual({
        project: SMALL,
        count: 1,
      });
      expect(yield* openLanes).toEqual([FLOOD]);
      expect(yield* isLate(FLOOD)).toEqual({ late: true });
      expect(yield* isLate(SMALL)).toEqual({ late: false });
      yield* untilFolded(lake, () => 10);
      expect(yield* isLate(FLOOD)).toEqual({ late: false });
      expect(numbers(yield* counted)).toEqual([
        { project: FLOOD, count: 240 },
        { project: SMALL, count: 1 },
      ]);
    }),
  );

  it.effect(
    "gets out of the way in two runs, however many files it fills",
    () =>
      Effect.gen(function* () {
        yield* threeProjects;
        const lake = yield* lakeOf([
          ...inSnapshots(flood(400), 10),
          [small(0)],
        ]);
        yield* foldRun(lake, 8);
        yield* foldRun(lake, 8);
        expect(yield* openLanes).toEqual([FLOOD]);
        expect(numbers(yield* counted)).toContainEqual({
          project: SMALL,
          count: 1,
        });
      }),
  );

  it.effect("isn't opened when nobody else waits", () =>
    Effect.gen(function* () {
      yield* threeProjects;
      const lake = yield* lakeOf([[small(0)], flood(100), flood(100, 100)]);
      for (let run = 0; run < 6; run += 1) {
        yield* foldRun(lake, 10);
        expect(yield* openLanes).toEqual([]);
      }
      expect(numbers(yield* counted)).toContainEqual({
        project: FLOOD,
        count: 200,
      });
    }),
  );

  it.effect("shares the time with another flooding project's lane", () =>
    Effect.gen(function* () {
      yield* threeProjects;
      const both = flood(200).flatMap((row, index) => [row, clickAt(index, 3)]);
      const lake = yield* lakeOf([[...both, small(0)]]);
      const pages = new Map<number, number>();
      for (let run = 0; run < 6; run += 1) {
        yield* foldRun(lake, 8, ({ lane }) => {
          if (lane !== undefined) {
            pages.set(lane, (pages.get(lane) ?? 0) + 1);
          }
          return "done";
        });
      }
      expect(yield* openLanes).toEqual([1, 3]);
      expect(
        Math.abs((pages.get(1) ?? 0) - (pages.get(3) ?? 0)),
      ).toBeLessThanOrEqual(1);
      expect(pages.get(1)).toBeGreaterThan(3);
    }),
  );

  it.effect("that fails doesn't stop the main cursor", () =>
    Effect.gen(function* () {
      yield* threeProjects;
      const lake = yield* lakeOf([[...flood(200), small(0)]]);
      yield* foldRun(lake, 10, ({ lane }) =>
        lane === undefined ? "done" : "stopped before",
      );
      const more = yield* lakeOf([[...flood(200), small(0)], [small(1)]]);
      yield* foldRun(more, 10, ({ lane }) =>
        lane === undefined ? "done" : "stopped before",
      );
      expect(numbers(yield* counted)).toContainEqual({
        project: SMALL,
        count: 2,
      });
      yield* untilFolded(more, () => 10);
      expect(numbers(yield* counted)).toContainEqual({
        project: FLOOD,
        count: 200,
      });
    }),
  );

  it.effect("goes away with its project, and the others go on", () =>
    Effect.gen(function* () {
      yield* threeProjects;
      const lake = yield* lakeOf([[...flood(400), small(0)]]);
      yield* foldRun(lake, 4);
      expect(yield* openLanes).toEqual([FLOOD]);
      yield* portableSql(
        `update projects set deleting_at = '2026-12-21T00:00:00.000Z' where id = ${FLOOD}`,
      );
      yield* (yield* Fold).apply({
        _tag: "FenceDeletedProject",
        projectId: FLOOD,
      });
      yield* foldRun(lake, 4);
      expect(yield* openLanes).toEqual([]);
      expect(numbers(yield* counted)).toContainEqual({
        project: SMALL,
        count: 1,
      });
    }),
  );
});
