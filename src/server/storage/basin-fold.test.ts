import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Option } from "effect";
import { TestClock } from "effect/testing";

import { basinEventQuery } from "../../stacks/cloudflare/event-query.ts";
import { cronTrigger } from "../../stacks/cloudflare/jobs.ts";
import { cloudflareLake } from "../../stacks/cloudflare/lake.ts";
import {
  caughtUp,
  drain,
  eventColumns,
  lakeOf,
  freshState,
  pageRecorder,
  parquetFile,
  sequential,
  tick,
  uuids,
} from "../testing/fold-lake.ts";
import type { Column, Fate, PageRecord } from "../testing/fold-lake.ts";
import { pageSource } from "./basin-consumer-source.ts";
import {
  MAX_IDENTITIES,
  MAX_PROJECTS,
  PAGE_BYTES,
  PAGE_ROWS,
} from "./basin-page.ts";
import { EventQuery } from "./event-query.ts";
import { overlapGuard, pacedWake } from "./fold-pacing.ts";
import { FoldResult } from "./fold-runner.ts";
import { FoldTelemetry } from "./fold-telemetry.ts";

const file = (rows: number, overrides: Record<string, Column> = {}, tag = 0) =>
  parquetFile(rows, { ...eventColumns(tag), ...overrides });
const random = (state: { seed: number }) => {
  state.seed = (state.seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return state.seed / 2_147_483_648;
};
// oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
const env = (settings: Record<string, unknown>) => settings as unknown as Env;

describe("merged pages and flush caps", () => {
  it.effect(
    "merges 512-row windows into 2048-row pages and never crosses a file",
    () =>
      Effect.gen(function* test() {
        const lake = yield* lakeOf([[file(5000), file(100, {}, 1)]]);
        const { log } = yield* drain(lake);
        expect(log.map(({ page }) => page.rows.length)).toEqual([
          2048, 2048, 904, 100,
        ]);
        expect(log.map(({ page }) => page.span?.reason)).toEqual([
          "rows",
          "rows",
          "file-end",
          "file-end",
        ]);
        expect(new Set(uuids(log)).size).toBe(5100);
      }),
  );

  it.effect("flushes at 4 MiB of charged bytes", () =>
    Effect.gen(function* test() {
      const pad = "x".repeat(6000);
      const lake = yield* lakeOf([
        [
          file(1500, {
            properties: (index) => JSON.stringify({ value: index, pad }),
          }),
        ],
      ]);
      const { log } = yield* drain(lake);
      expect(log.length).toBeGreaterThan(1);
      for (const { page } of log) {
        expect(page.span?.bytes).toBeLessThanOrEqual(PAGE_BYTES);
        expect(page.rows.length).toBeLessThan(PAGE_ROWS);
      }
      expect(log[0]?.page.span?.reason).toBe("bytes");
      expect(uuids(log)).toHaveLength(1500);
    }),
  );

  it.effect("flushes at 128 identify/alias events", () =>
    Effect.gen(function* test() {
      const kinds = [
        "$identify",
        "$create_alias",
        "$merge_dangerously",
        "click",
      ];
      const lake = yield* lakeOf([
        [file(600, { event: (index) => kinds[index % 4] ?? "click" })],
      ]);
      const { log } = yield* drain(lake);
      for (const { page } of log) {
        const merges = page.rows.filter((row) => row.event !== "click").length;
        expect(merges).toBeLessThanOrEqual(MAX_IDENTITIES);
      }
      expect(log[0]?.page.rows.length).toBe(170);
      expect(log[0]?.page.span?.reason).toBe("identities");
    }),
  );

  it.effect("flushes at 64 distinct projects", () =>
    Effect.gen(function* test() {
      const lake = yield* lakeOf([
        [file(1000, { project_id: (index) => BigInt(1 + (index % 100)) })],
      ]);
      const { log } = yield* drain(lake);
      for (const { page } of log) {
        expect(
          new Set(page.rows.map((row) => row.project_id)).size,
        ).toBeLessThanOrEqual(MAX_PROJECTS);
      }
      expect(log[0]?.page.rows.length).toBe(MAX_PROJECTS);
      expect(log[0]?.page.span?.reason).toBe("projects");
      expect(uuids(log)).toHaveLength(1000);
    }),
  );
});

describe("committed pages", () => {
  it.effect(
    "records only confirmed commits, contiguous across faulty ticks",
    () =>
      Effect.gen(function* test() {
        const lake = yield* lakeOf([
          [file(3000), file(700, {}, 1)],
          [],
          [file(2500, {}, 2)],
        ]);
        const state = freshState();
        const records: PageRecord[] = [];
        const seeded = { seed: 7 };
        const fates: readonly Fate[] = ["ok", "ok", "cas", "crash"];
        yield* sequential(300, () =>
          Effect.gen(function* round() {
            const recorder = pageRecorder();
            const exit = yield* tick(
              lake,
              state,
              {
                probe: recorder.probe,
                budget: 1 + Math.floor(random(seeded) * 3),
              },
              () => fates[Math.floor(random(seeded) * 4)] ?? "ok",
            );
            records.push(...recorder.records);
            return caughtUp(exit);
          }),
        );
        expect(records.map((record) => record.cursorAfter)).toEqual(
          state.log.map(({ page }) => page.next),
        );
        expect(records.map((record) => record.cursorBefore)).toEqual(
          state.log.map(({ expected }) => expected),
        );
        let previous: PageRecord | undefined;
        const covered = new Map<string, number>();
        for (const record of records) {
          expect(record.rows).toBe(record.end - record.start);
          expect(record.cursorBefore).toEqual(previous?.cursorAfter ?? null);
          expect(record.start).toBe(covered.get(record.snapshotId) ?? 0);
          covered.set(record.snapshotId, record.end);
          previous = record;
        }
        expect(Object.fromEntries(covered)).toEqual({
          "1": 3700,
          "2": 0,
          "3": 2500,
        });
        expect(
          records.find((record) => record.snapshotId === "2")?.reason,
        ).toBe("empty");
        expect(records.at(-1)?.cursorAfter).toEqual(state.cursor);
        expect(state.cursor).toEqual({
          table: "fold",
          parent: "3",
          child: null,
          offset: 0,
        });
      }),
  );
});

describe("telemetry", () => {
  it.effect("counts R2 reads and bytes, windows and commits", () =>
    Effect.gen(function* test() {
      const lake = yield* lakeOf([[file(3000)]]);
      const telemetry = new FoldTelemetry();
      const state = freshState();
      yield* tick(lake, state, { probe: telemetry });
      const report = telemetry.report();
      const bytes = [...lake.archive.values()].reduce(
        (sum, value) => sum + value.byteLength,
        0,
      );
      expect(report.r2_reads).toBe(3);
      expect(report.r2_bytes).toBe(bytes);
      expect(report.windows).toBe(6);
      expect(report.commits).toBe(2);
      expect(report.pages).toBe(2);
      expect(report.rows).toBe(3000);
      for (const key of [
        "elapsed_ms",
        "statements",
        "statement_ms",
        "statement_ms_mean",
        "commit_ms",
        "pool_wait_ms",
        "r2_ms",
        "window_ms",
      ]) {
        expect(report).toHaveProperty(key);
      }
    }),
  );

  it.effect("buffers files up to 16 MiB in one read", () =>
    Effect.gen(function* test() {
      let reads = 0;
      const medium = {
        byteLength: 4 * 1024 * 1024 + 1,
        slice: (start: number, end?: number) => {
          reads++;
          return new ArrayBuffer((end ?? 0) - start);
        },
      };
      const buffered = yield* pageSource(medium);
      expect(buffered.byteLength).toBe(medium.byteLength);
      expect(reads).toBe(1);
      const short = {
        byteLength: 16 * 1024 * 1024,
        slice: () => new ArrayBuffer(11),
      };
      const refused = yield* Effect.flip(pageSource(short));
      expect(refused.message).toContain("Short Basin file");
    }),
  );

  it.effect("streams a file above the buffer limit by range reads", () =>
    Effect.gen(function* test() {
      const lake = yield* lakeOf([[file(1200)]]);
      const telemetry = new FoldTelemetry();
      const state = freshState();
      yield* tick(lake, state, { probe: telemetry, bufferBytes: 0 });
      expect(telemetry.report().r2_reads).toBeGreaterThan(3);
      expect(uuids(state.log)).toHaveLength(1200);
    }),
  );
});

describe("placement: the Durable Object only", () => {
  const processing = { cron: "* * * * *", scheduledTime: 1000 };
  const lake = {
    LAKE: {
      get: () => Promise.resolve(null),
      head: () => Promise.resolve(null),
    },
    LAKE_CATALOG: {
      accountId: "a",
      bucket: "lake",
      warehouse: "a_lake",
      catalogUri: "https://catalog.invalid",
      sqlUrl: "https://sql.invalid",
    },
    BASIN_TOKEN: "basin-token",
  };
  const runProcessing = (bindings: Record<string, unknown>) =>
    Effect.runPromise(
      cronTrigger(processing, env({ ...lake, ...bindings })).pipe(
        Effect.provide(cloudflareLake),
        Effect.provideService(EventQuery, basinEventQuery(Option.none())),
      ),
    );

  it("calls fold-v1 with the enam hint and fails without the binding", async () => {
    const calls: unknown[] = [];
    const result = FoldResult.Overlapped();
    const BASIN_FOLD = {
      idFromName: (name: string) => ({ name }),
      get: (id: unknown, options: unknown) => {
        calls.push([id, options]);
        return { tick: () => Promise.resolve(result) };
      },
    };
    await expect(
      runProcessing({ DATABASE_PROVIDER: "postgres", BASIN_FOLD }),
    ).rejects.toThrow(
      'The identity publisher (namespace identity) is not configured: DATABASE_PROVIDER is "postgres", but the Worker has no HYPERDRIVE binding.',
    );
    expect(calls).toEqual([[{ name: "fold-v1" }, { locationHint: "enam" }]]);
    await expect(runProcessing({})).rejects.toThrow(
      "BASIN_FOLD Durable Object binding is missing",
    );
    const failing = {
      ...BASIN_FOLD,
      get: () => ({
        tick: () => Promise.resolve(FoldResult.Failed({ error: "boom" })),
      }),
    };
    await expect(runProcessing({ BASIN_FOLD: failing })).rejects.toThrow(
      "boom",
    );
  });

  it("drops an overlapping tick and runs the next one", async () => {
    const guard = overlapGuard();
    let release: (() => void) | undefined;
    let runs = 0;
    const first = guard(() => {
      runs++;
      return new Promise<FoldResult>((resolve) => {
        release = () => {
          resolve(FoldResult.Folded({}));
        };
      });
    });
    const second = await guard(() => {
      runs++;
      return Promise.resolve(FoldResult.Folded({}));
    });
    expect(second).toEqual(FoldResult.Overlapped());
    await Promise.resolve();
    release?.();
    expect(await first).toEqual(FoldResult.Folded({}));
    expect(
      await guard(() => {
        runs++;
        return Promise.resolve(FoldResult.Folded({}));
      }),
    ).toEqual(FoldResult.Folded({}));
    expect(runs).toBe(2);
    await expect(guard(() => Promise.reject(new Error("x")))).rejects.toThrow(
      "x",
    );
    expect(await guard(() => Promise.resolve(FoldResult.Folded({})))).toEqual(
      FoldResult.Folded({}),
    );
  });
});

describe("wakes from waiting pages", () => {
  it.effect("fold at most every two seconds however many pages wait", () =>
    Effect.gen(function* test() {
      const folds: number[] = [];
      const wake = pacedWake(
        Effect.map(Clock.currentTimeMillis, (now) => {
          folds.push(now);
          return FoldResult.Folded({});
        }),
      );
      yield* Effect.repeat(
        Effect.andThen(
          Effect.all([wake, wake, wake], { concurrency: "unbounded" }),
          TestClock.adjust("500 millis"),
        ),
        { times: 15 },
      );
      expect(folds).toEqual([0, 2000, 4000, 6000]);
    }),
  );

  it.effect("leave cron a minute after a failed fold ends", () =>
    Effect.gen(function* test() {
      const folds: number[] = [];
      const wake = pacedWake(
        Effect.gen(function* slowFailure() {
          folds.push(yield* Clock.currentTimeMillis);
          yield* TestClock.adjust("12 seconds");
          return FoldResult.Failed({ error: "boom" });
        }),
      );
      yield* wake;
      yield* wake;
      yield* TestClock.adjust("59 seconds");
      yield* wake;
      yield* TestClock.adjust("1 second");
      yield* wake;
      expect(folds).toEqual([0, 72_000]);
    }),
  );
});
