import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { parquetReadObjects } from "hyparquet";

import {
  caughtUp,
  drain,
  eventColumns,
  lakeOf,
  freshState,
  pageRecorder,
  parquetFile,
  sequential,
  statusOf,
  tick,
  uuids,
} from "../testing/fold-lake.ts";
import type { PageRecord, TickOptions } from "../testing/fold-lake.ts";

const file = (rows: number) => parquetFile(rows, eventColumns(0));
const slow = (
  clock: { now: number },
  windowMs = 12_000,
  budgetMs = 45_000,
): TickOptions => ({
  deadline: {
    now: Effect.sync(() => clock.now),
    startMs: clock.now,
    budgetMs,
  },
  readRows: (options) => {
    clock.now += windowMs;
    return parquetReadObjects(options);
  },
});

const validRecord = (record: PageRecord) => {
  const { tickStartMs, budgetMs, commitReserveMs } = record;
  if (tickStartMs === null || budgetMs === null || commitReserveMs === null) {
    return false;
  }
  const ordered =
    tickStartMs <= record.deadlineDecisionMs &&
    record.deadlineDecisionMs <= record.commitStartMs &&
    record.commitStartMs <= record.committedMs;
  if (record.reason !== "deadline") {
    return ordered;
  }
  const remaining = budgetMs - (record.deadlineDecisionMs - tickStartMs);
  return (
    ordered &&
    remaining <
      record.maxFetchSoFarMs +
        Math.max(commitReserveMs, record.maxCommitSoFarMs)
  );
};
const firstPage = (budgetMs: number) =>
  Effect.gen(function* page() {
    const lake = yield* lakeOf([[file(3000)]]);
    const clock = { now: 1_000_000 };
    const recorder = pageRecorder();
    yield* tick(lake, freshState(), {
      ...slow(clock, 10_000, budgetMs),
      probe: recorder.probe,
    });
    return recorder.records[0];
  });

describe("deadline", () => {
  it.effect(
    "commits a prefix before a fetch that would overrun, so every tick advances",
    () =>
      Effect.gen(function* test() {
        const lake = yield* lakeOf([[file(6000)]]);
        const state = freshState();
        const clock = { now: 0 };
        const offsets: number[] = [];
        yield* sequential(20, (count) =>
          Effect.gen(function* round() {
            const before = state.log.length;
            clock.now = count * 60_000;
            const options = slow(clock);
            const deadline = clock.now + 45_000;
            const exit = yield* tick(
              lake,
              state,
              options,
              () => "ok",
              () => {
                expect(clock.now).toBeLessThan(deadline);
                clock.now += 500;
              },
            );
            expect(Exit.isSuccess(exit)).toBe(true);
            expect(state.log.length).toBeGreaterThan(before);
            offsets.push(state.cursor?.offset ?? -1);
            return caughtUp(exit);
          }),
        );
        expect(state.log[0]?.page.rows.length).toBe(1536);
        expect(state.log[0]?.page.span?.reason).toBe("deadline");
        expect(uuids(state.log)).toEqual(uuids((yield* drain(lake)).log));
        expect(offsets.slice(0, 3)).toEqual([1536, 3072, 4608]);
      }),
  );

  it.effect("checks the deadline before each commit and each fetch", () =>
    Effect.gen(function* test() {
      const lake = yield* lakeOf([[file(3000)]]);
      const state = freshState();
      const clock = { now: 0 };
      const exit = yield* tick(lake, state, {
        deadline: {
          now: Effect.sync(() => clock.now),
          startMs: 0,
          budgetMs: 45_000,
        },
        readRows: (options) => {
          clock.now += 50_000;
          return parquetReadObjects(options);
        },
      });
      expect(statusOf(exit)).toBe("tick deadline reached");
      expect(state.log).toHaveLength(1);
      expect(state.log[0]?.page.span?.reason).toBe("deadline");
      let reads = 0;
      yield* tick(lake, state, {
        deadline: {
          now: Effect.sync(() => 46_000),
          startMs: 0,
          budgetMs: 45_000,
        },
        readRows: (options) => {
          reads++;
          return parquetReadObjects(options);
        },
      });
      expect(reads).toBe(0);
    }),
  );
});

describe("deadline predicate", () => {
  it.effect(
    "fetches when remaining equals the threshold (strictly less flushes)",
    () =>
      Effect.gen(function* test() {
        const record = yield* firstPage(45_000);
        expect(record?.reason).toBe("rows");
        expect(record?.rows).toBe(2048);
      }),
  );
  it.effect(
    "flushes on deadline one millisecond below the threshold and records its inputs",
    () =>
      Effect.gen(function* test() {
        const record = yield* firstPage(44_999);
        expect(record).toMatchObject({
          reason: "deadline",
          rows: 1536,
          tickStartMs: 1_000_000,
          budgetMs: 44_999,
          commitReserveMs: 5000,
          deadlineDecisionMs: 1_030_000,
          maxFetchSoFarMs: 10_000,
          maxCommitSoFarMs: 0,
          commitStartMs: 1_030_000,
        });
        expect(record && validRecord(record)).toBe(true);
      }),
  );
  it.effect("commits at most one page once remaining <= 0, then stops", () =>
    Effect.gen(function* test() {
      const lake = yield* lakeOf([[file(600)], [file(600)]]);
      const state = freshState();
      const clock = { now: 0 };
      const exit = yield* tick(lake, state, slow(clock, 45_000, 45_000));
      expect(statusOf(exit)).toBe("tick deadline reached");
      expect(state.log).toHaveLength(1);
      expect(state.cursor?.offset).toBe(512);
    }),
  );
  it.effect(
    "advances every tick even when each fetch outlasts the whole budget",
    () =>
      Effect.gen(function* test() {
        const lake = yield* lakeOf([[file(1200)]]);
        const state = freshState();
        const clock = { now: 0 };
        const offsets: number[] = [];
        yield* sequential(10, (count) =>
          Effect.gen(function* round() {
            clock.now = count * 120_000;
            const exit = yield* tick(lake, state, slow(clock, 60_000, 45_000));
            offsets.push(state.cursor?.offset ?? -1);
            return caughtUp(exit);
          }),
        );
        expect(offsets.slice(0, 2)).toEqual([512, 1024]);
        expect(uuids(state.log)).toEqual(uuids((yield* drain(lake)).log));
      }),
  );
  it.effect(
    "emits a valid trace for every page of a slow multi-tick drain",
    () =>
      Effect.gen(function* test() {
        const lake = yield* lakeOf([[file(6000)]]);
        const state = freshState();
        const clock = { now: 0 };
        const records: PageRecord[] = [];
        yield* sequential(20, (count) =>
          Effect.gen(function* round() {
            clock.now = count * 60_000;
            const recorder = pageRecorder();
            const exit = yield* tick(
              lake,
              state,
              { ...slow(clock), probe: recorder.probe },
              () => "ok",
              () => {
                clock.now += 500;
              },
            );
            records.push(...recorder.records);
            return caughtUp(exit);
          }),
        );
        expect(records.some((record) => record.reason === "deadline")).toBe(
          true,
        );
        expect(records.every((record) => validRecord(record))).toBe(true);
        let previous: PageRecord | undefined;
        for (const record of records) {
          expect(record.cursorBefore).toEqual(previous?.cursorAfter ?? null);
          expect(record.start).toBe(previous?.end ?? 0);
          if (previous?.tickStartMs === record.tickStartMs) {
            expect(record.maxFetchSoFarMs).toBeGreaterThanOrEqual(
              previous.maxFetchSoFarMs,
            );
            expect(record.maxCommitSoFarMs).toBeGreaterThanOrEqual(
              previous.maxCommitSoFarMs,
            );
          }
          previous = record;
        }
        expect(previous?.end).toBe(6000);
        expect(previous?.cursorAfter).toEqual(state.cursor);
      }),
  );
  for (const step of [0, 1]) {
    it.effect(
      `keeps tickStart <= decision <= commitStart <= committed (step ${step} ms)`,
      () =>
        Effect.gen(function* test() {
          const lake = yield* lakeOf([[file(513)], []]);
          const state = freshState();
          const records: PageRecord[] = [];
          yield* sequential(3, (count) =>
            Effect.gen(function* round() {
              let ms = 1_800_000_010_000 + count * 60_000;
              const recorder = pageRecorder();
              const exit = yield* tick(lake, state, {
                probe: recorder.probe,
                deadline: {
                  startMs: ms,
                  budgetMs: 16_000,
                  now: Effect.sync(() => {
                    ms += step;
                    return ms;
                  }),
                },
                readRows: (options) => {
                  ms += count === 0 ? 9000 : 0;
                  return parquetReadObjects(options);
                },
              });
              expect(Exit.isSuccess(exit)).toBe(true);
              records.push(...recorder.records);
              return caughtUp(exit);
            }),
          );
          expect(records.map((record) => record.reason)).toEqual([
            "deadline",
            "file-end",
            "empty",
          ]);
          expect(records.every((record) => validRecord(record))).toBe(true);
          for (const record of records) {
            expect(record.remainingMs).toBe(
              (record.budgetMs ?? 0) -
                (record.deadlineDecisionMs - (record.tickStartMs ?? 0)),
            );
          }
        }),
    );
  }
});
