import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { BEFORE, event, settled, statusOf } from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import type { SentEvent } from "../testing/event-lake.ts";
import { stored } from "../testing/fold-records.ts";
import {
  clickAt,
  counted,
  FLOOD,
  flood,
  foldRun,
  lakeOf,
  numbers,
  openLanes,
  SMALL,
  small,
  strictly,
  threeProjects,
  untilFolded,
} from "../testing/lane-history.ts";
import { readFoldLag, receiptsWait } from "./fold-lag.ts";

const HOUR = 3_600_000;

const storedHoursAgo = (
  lake: Effect.Success<ReturnType<typeof lakeOf>>,
  hours: number,
) => {
  for (const snapshot of lake.metadata.snapshots ?? []) {
    snapshot["timestamp-ms"] = Date.now() - hours * HOUR;
  }
  return lake;
};

const rotate = ({
  metadata,
}: Pick<Effect.Success<ReturnType<typeof lakeOf>>, "metadata">) =>
  Effect.gen(function* () {
    const behind = receiptsWait(yield* readFoldLag(Effect.succeed(metadata)));
    const fold = yield* Fold;
    return yield* fold.apply({ _tag: "RotateReceipts", behind });
  });

const receiptsDue = Effect.suspend(() =>
  portableSql(
    `update basin_receipt_window
      set rotated_at = '${new Date(Date.now() - 169 * HOUR).toISOString()}'`,
  ),
);

const foldedAWeekAgo = Effect.gen(function* () {
  yield* threeProjects;
  const lake = yield* lakeOf([[clickAt(0)]]);
  yield* foldRun(lake, 1);
  yield* rotate(lake);
  yield* receiptsDue;
  expect(yield* rotate(lake)).toBe(true);
  yield* receiptsDue;
});

onEachDatabase("receipts that are due to go", (it) => {
  it.effect.each([
    ["a lane is 29 hours behind", 29, 6, [FLOOD]],
    ["the main cursor is 30 hours behind", 30, 1, []],
  ] as const)(
    "stay while %s, so an event sent again counts once",
    ([, hours, pages, lanes]) =>
      Effect.gen(function* () {
        yield* foldedAWeekAgo;
        const lake = storedHoursAgo(
          yield* lakeOf([
            [clickAt(0)],
            [...flood(100, 1), clickAt(0), small(0)],
          ]),
          hours,
        );
        yield* foldRun(lake, pages);
        expect(yield* openLanes).toEqual(lanes);
        expect(yield* rotate(lake)).toBe(false);
        yield* untilFolded(lake, () => pages);
        expect(numbers(yield* counted)).toEqual([
          { project: FLOOD, count: 101 },
          { project: SMALL, count: 1 },
        ]);
        expect(yield* rotate(lake)).toBe(true);
      }),
  );

  it.effect("go when nothing waits, however old the last event is", () =>
    Effect.gen(function* () {
      yield* foldedAWeekAgo;
      const lake = storedHoursAgo(yield* lakeOf([[clickAt(0)]]), 72);
      expect(yield* rotate(lake)).toBe(true);
    }),
  );
});

const removePerson = (projectId: number, distinctId: string) =>
  Effect.flatMap(Fold, (fold) =>
    fold.apply({
      _tag: "DeletePersons",
      projectId,
      target: { distinctIds: [distinctId] },
      flags: { deleteEvents: true, deleteRecordings: false, keepPerson: false },
    }),
  );

const people = (projectId: number) =>
  Effect.map(
    stored(
      `select distinct_id from person_distinct_ids where project_id = ${projectId}`,
    ),
    (rows) => rows.map((row) => row["distinct_id"]),
  );

const PAGES = 4;

const visitors = (count: number) =>
  Array.from({ length: count }, (_item, index) =>
    event(`visitor-${index % 9}`, BEFORE, FLOOD),
  );

const read = (lake: ReturnType<typeof eventLake>) => ({
  table: lake.lake,
  metadata: lake.metadata(),
});

const flooded = (
  { project, person }: { readonly project: number; readonly person: string },
  late: readonly SentEvent[] = [],
) =>
  Effect.gen(function* () {
    yield* threeProjects;
    const lake = eventLake();
    yield* lake.append([
      event("somebody", BEFORE, FLOOD),
      event(person, BEFORE, project),
    ]);
    yield* untilFolded(read(lake), strictly);
    yield* removePerson(project, person);
    yield* settled(lake);
    yield* lake.append([
      ...visitors(60),
      ...late,
      event("somebody", BEFORE, SMALL),
    ]);
    return lake;
  });

const dataHolding = (lake: ReturnType<typeof eventLake>, text: string) =>
  lake.holding(text).filter((path) => path.endsWith(".parquet"));

const erased = (lake: ReturnType<typeof eventLake>) =>
  Effect.gen(function* () {
    yield* lake.expire;
    yield* settled(lake);
  });

onEachDatabase("a person's deletion while a lane is behind", (it) => {
  it.effect("finishes when the lane is another project's", () =>
    Effect.gen(function* () {
      const lake = yield* flooded({ project: SMALL, person: "gone" });
      yield* foldRun(read(lake), PAGES);
      yield* erased(lake);
      expect(yield* openLanes).toEqual([FLOOD]);
      expect(yield* statusOf(SMALL)).toEqual([true]);
      expect(dataHolding(lake, "gone")).toEqual([]);
    }),
  );

  it.effect("stays pending in the lane's own project until it caught up", () =>
    Effect.gen(function* () {
      const lake = yield* flooded({ project: FLOOD, person: "gone" });
      yield* foldRun(read(lake), PAGES);
      yield* erased(lake);
      expect(yield* statusOf(FLOOD)).toEqual([false]);
      yield* untilFolded(read(lake), () => PAGES);
      yield* erased(lake);
      expect(yield* statusOf(FLOOD)).toEqual([true]);
    }),
  );

  it.effect.each([
    ["readable", "{}"],
    ["unreadable", "{broken"],
  ] as const)(
    "holds after the lane reads an older %s event",
    ([, properties]) =>
      Effect.gen(function* () {
        const lake = yield* flooded({ project: FLOOD, person: "gone" }, [
          { ...event("gone", BEFORE, FLOOD), properties },
        ]);
        yield* portableSql(
          "update event_deletions set delete_verified_at = created_at",
        );
        yield* foldRun(read(lake), PAGES);
        expect(yield* openLanes).toEqual([FLOOD]);
        expect(yield* statusOf(FLOOD)).toEqual([false]);
        yield* untilFolded(read(lake), () => PAGES);
        expect(yield* people(FLOOD)).not.toContain("gone");
        yield* settled(lake);
        yield* erased(lake);
        expect(yield* statusOf(FLOOD)).toEqual([true]);
        expect(dataHolding(lake, "gone")).toEqual([]);
      }),
  );
});
