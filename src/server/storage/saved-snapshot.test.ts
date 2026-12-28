import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";

import {
  caughtUp,
  drain,
  eventColumns,
  lakeOf,
  parquetFile,
  tick,
  uuids,
} from "../testing/fold-lake.ts";
import { PAGE_ROWS } from "./basin-consumer-source.ts";

type FoldLake = Effect.Success<ReturnType<typeof lakeOf>>;

const DAY = 86_400_000;
const NEW_ROWS = PAGE_ROWS + 5;
const eventsOf = (tag: number, rows: number) =>
  Array.from({ length: rows }, (_value, index) =>
    eventColumns(tag)["uuid"]?.(index),
  );

const at = (lake: FoldLake, head: number) => ({
  ...lake,
  metadata: {
    ...lake.metadata,
    "current-snapshot-id": head,
    snapshots: (lake.metadata.snapshots ?? []).slice(0, head),
  },
});

const cleaned = (
  lake: FoldLake,
  ages: readonly number[],
  { olderThan, keep }: { olderThan: number; keep: number },
) => {
  const snapshots = lake.metadata.snapshots ?? [];
  const kept = snapshots.filter(
    (_snapshot, index) =>
      index >= snapshots.length - keep || (ages[index] ?? 0) <= olderThan,
  );
  for (const snapshot of snapshots) {
    if (!kept.includes(snapshot)) {
      const id = String(snapshot["snapshot-id"]);
      for (const path of lake.archive.keys()) {
        if (
          path === `manifest-${id}` ||
          path === `entries-${id}` ||
          path.startsWith(`s${id}/`)
        ) {
          lake.archive.delete(path);
        }
      }
    }
  }
  return { ...lake, metadata: { ...lake.metadata, snapshots: kept } };
};

const SHIPPED = { olderThan: 7 * DAY, keep: 1 };

const quietLake = lakeOf([
  [parquetFile(3, eventColumns(1))],
  [parquetFile(NEW_ROWS, eventColumns(2))],
  [parquetFile(2, eventColumns(3))],
]);

describe("a fold whose saved snapshot is older than the cleanup age", () => {
  it.effect("reads every event after cleanup removed that snapshot", () =>
    Effect.gen(function* () {
      const lake = yield* quietLake;
      const state = yield* drain(at(lake, 1));
      const left = cleaned(at(lake, 2), [8 * DAY, 60_000], SHIPPED);
      expect(left.metadata.snapshots).toHaveLength(1);
      expect(caughtUp(yield* tick(left, state))).toBe(true);
      expect(uuids(state.log)).toEqual([
        ...eventsOf(1, 3),
        ...eventsOf(2, NEW_ROWS),
      ]);
      expect(state.cursor?.parent).toBe("2");
    }),
  );

  it.effect("carries on halfway through the new snapshot", () =>
    Effect.gen(function* () {
      const lake = yield* quietLake;
      const state = yield* drain(at(lake, 1));
      yield* tick(at(lake, 2), state, { budget: 1 });
      expect(state.cursor).toMatchObject({ parent: "1", child: "2" });
      const left = cleaned(lake, [8 * DAY, 60_000, 0], SHIPPED);
      expect(caughtUp(yield* tick(left, state))).toBe(true);
      expect(uuids(state.log)).toEqual([
        ...eventsOf(1, 3),
        ...eventsOf(2, NEW_ROWS),
        ...eventsOf(3, 2),
      ]);
    }),
  );

  it.effect("stops where it is when an unread snapshot is gone too", () =>
    Effect.gen(function* () {
      const lake = yield* quietLake;
      const state = yield* drain(at(lake, 1));
      const before = state.cursor;
      const left = cleaned(lake, [16 * DAY, 8 * DAY, 0], SHIPPED);
      expect(Exit.isFailure(yield* tick(left, state))).toBe(true);
      expect(state.cursor).toEqual(before);
      expect(uuids(state.log)).toEqual(eventsOf(1, 3));
    }),
  );
});
