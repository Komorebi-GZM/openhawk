import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect } from "@effect/vitest";
import { Effect, Fiber, Queue } from "effect";

import { Fold, FoldFailed } from "../../fold/fold.ts";
import type { FoldPage } from "../../fold/page.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { memoryAttempts } from "../testing/fold-attempts.ts";
import { eventColumns, foldLake, parquetFile } from "../testing/fold-lake.ts";
import { stored } from "../testing/fold-records.ts";
import { capturedLogs } from "../testing/logs.ts";
import { addProject } from "../testing/projects.ts";
import { consumeBasin } from "./basin-consumer.ts";
import { EventTables } from "./event-tables.ts";
import { FoldAttempts } from "./fold-attempts.ts";

const CAUGHT_UP = "caught up to pinned snapshot";
const PAGE = 2048;

type ApplyPage = Fold["Service"]["applyPage"];

const rowsIn = ({ projects }: FoldPage) =>
  projects.reduce((total, { rows }) => total + rows, 0);

const refusing = (state: string) =>
  Effect.fail(new FoldFailed({ state, message: "refused" }));

const folding = (
  rows: number,
  applyWith: (apply: ApplyPage) => ApplyPage,
  attempts = memoryAttempts(),
) =>
  Effect.gen(function* () {
    yield* addProject("phc_a");
    const { metadata, table } = yield* Effect.promise(() =>
      foldLake([[parquetFile(rows, eventColumns(0))]]),
    );
    const fold = yield* Fold;
    const apply = applyWith(fold.applyPage);
    const runs: number[][] = [];
    const run = Effect.suspend(() => {
      const sizes: number[] = [];
      runs.push(sizes);
      return consumeBasin().pipe(
        Effect.match({
          onFailure: () => "failed",
          onSuccess: ({ status }) => status,
        }),
        Effect.provideService(
          Fold,
          Fold.of({
            ...fold,
            applyPage: (page) => {
              sizes.push(rowsIn(page));
              return apply(page);
            },
          }),
        ),
        Effect.provideService(FoldAttempts, attempts),
        Effect.provideService(
          EventTables,
          EventTables.of({
            events: Effect.succeed({
              ...table,
              load: Effect.succeed(metadata),
            }),
            identityBuilds: Effect.die("the fold builds no identities"),
          }),
        ),
      );
    });
    return { run, runs };
  });

const expectCounted = (count: number) =>
  Effect.gen(function* () {
    expect(yield* stored("select event, count from event_counts")).toEqual([
      { event: "click", count },
    ]);
    expect(
      yield* stored("select project_id from basin_fold_quarantine"),
    ).toEqual([]);
  });

const guideQuery = Effect.map(
  Effect.promise(() =>
    readFile(
      path.join(import.meta.dirname, "../../../docs/maintenance.md"),
      "utf8",
    ),
  ),
  (guide) => /```sql\n(?<sql>.*?)```/su.exec(guide)?.groups?.["sql"] ?? "",
);

const untilCaughtUp = <Failure, Requirements>(
  run: Effect.Effect<string, Failure, Requirements>,
  most = 20,
) =>
  Effect.gen(function* () {
    for (let count = 1; count <= most; count += 1) {
      if ((yield* run) === CAUGHT_UP) {
        return count;
      }
    }
    return null;
  });

onEachDatabase("A page the database refuses quickly", (it) => {
  it.effect.each(["53200", "54000", "no SQLSTATE"])(
    "is folded in smaller pages after %s",
    (state) =>
      Effect.gen(function* () {
        const { run, runs } = yield* folding(
          3000,
          (apply) => (page) =>
            rowsIn(page) > 300 ? refusing(state) : apply(page),
        );
        expect(yield* untilCaughtUp(run)).toBe(1);
        expect(runs[0]?.slice(0, 3)).toEqual([PAGE, 256, 256]);
        yield* expectCounted(3000);
      }),
    60_000,
  );

  it.effect("logs why the database refused a page, and the new size", () =>
    Effect.gen(function* () {
      const logs = capturedLogs();
      const { run } = yield* folding(
        300,
        (apply) => (page) =>
          rowsIn(page) > 256 ? refusing("53200") : apply(page),
      );
      expect(yield* logs.capture(run)).toBe(CAUGHT_UP);
      const refusals = logs.lines.filter((line) =>
        line.includes("The database refused a page"),
      );
      expect(refusals).toEqual([expect.stringContaining('"rows":256')]);
      expect(refusals[0]).toContain("ms: refused");
      expect(logs.lines.join()).not.toContain("was stopped");
    }),
  );

  it.effect(
    "moves on in every run when only single rows fit",
    () =>
      Effect.gen(function* () {
        const { run, runs } = yield* folding(
          700,
          (apply) => (page) =>
            rowsIn(page) > 1 ? refusing("53200") : apply(page),
        );
        expect(yield* untilCaughtUp(run)).toBe(3);
        expect(runs.map((sizes) => sizes.filter((size) => size > 1))).toEqual([
          [700, 256, 32, 4],
          [380, 256, 32, 4],
          [60, 60, 32, 4],
        ]);
        yield* expectCounted(700);
      }),
    180_000,
  );

  it.effect.each([1, 60])(
    "gets full pages again in the second run after %i failed runs",
    (failed) =>
      Effect.gen(function* () {
        let down = true;
        const { run, runs } = yield* folding(
          6000,
          (apply) => (page) => (down ? refusing("08006") : apply(page)),
        );
        for (let count = 0; count < failed; count += 1) {
          expect(yield* run).toBe("failed");
        }
        expect(runs.at(-1)?.at(-1)).toBe(1);
        down = false;
        const back = runs.length;
        const started = performance.now();
        expect(yield* run).toBe("page budget reached");
        const first = performance.now();
        expect(yield* run).toBe(CAUGHT_UP);
        yield* Effect.logInfo("measured", {
          failed,
          smallMs: Math.round(first - started),
          fullMs: Math.round(performance.now() - first),
        });
        expect(runs[back]).toEqual(Array.from({ length: 320 }, () => 1));
        expect(runs[back + 1]).toEqual([PAGE, PAGE, 6000 - 320 - 2 * PAGE]);
        yield* expectCounted(6000);
      }),
    60_000,
  );

  it.effect.each([3, 6])(
    "keeps a good row after quick failures and then %i timeouts",
    (timeouts) =>
      Effect.gen(function* () {
        let state: string | null = "08006";
        const { run } = yield* folding(
          5,
          (apply) => (page) => (state === null ? apply(page) : refusing(state)),
        );
        expect(yield* run).toBe("failed");
        state = "57014";
        for (let count = 0; count < timeouts; count += 1) {
          expect(yield* run).toBe("failed");
        }
        state = null;
        expect(yield* untilCaughtUp(run)).not.toBeNull();
        yield* expectCounted(5);
      }),
    60_000,
  );

  it.effect.each(["timeout", "kill"])(
    "sets aside in the eighth run a row that always ends in a %s",
    (ending) =>
      Effect.gen(function* () {
        const tried = yield* Queue.unbounded<true>();
        const { run, runs } = yield* folding(5, (apply) => (page) => {
          if (page.expected !== null || page.set_aside !== undefined) {
            return apply(page);
          }
          return ending === "timeout"
            ? refusing("57014")
            : Effect.andThen(Queue.offer(tried, true), Effect.never);
        });
        for (let count = 0; count < 7; count += 1) {
          if (ending === "timeout") {
            expect(yield* run).toBe("failed");
          } else {
            const killed = yield* Effect.forkChild(run);
            yield* Queue.take(tried);
            yield* Fiber.interrupt(killed);
          }
        }
        const quarantined = stored(
          "select project_id, rows from basin_fold_quarantine",
        );
        expect(runs.map((sizes) => sizes.at(-1))).toEqual([
          5, 5, 5, 4, 1, 1, 1,
        ]);
        expect(yield* quarantined).toEqual([]);
        expect(yield* untilCaughtUp(run)).not.toBeNull();
        expect(yield* quarantined).toEqual([{ project_id: 1, rows: 1 }]);
        expect(yield* stored("select event, count from event_counts")).toEqual([
          { event: "click", count: 4 },
        ]);
      }),
    60_000,
  );

  it.effect(
    "counts each row once when the page was saved before it failed",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const { run } = yield* folding(3000, (apply) => (page) => {
          calls += 1;
          const lost = calls % 2 === 1 && calls < 8;
          return lost
            ? Effect.andThen(apply(page), refusing("08006"))
            : apply(page);
        });
        expect(yield* untilCaughtUp(run)).not.toBeNull();
        yield* expectCounted(3000);
      }),
    60_000,
  );

  it.effect(
    "counts each row once when the page is still being saved after it failed",
    () =>
      Effect.gen(function* () {
        const late: Fiber.Fiber<unknown, unknown>[] = [];
        const { run } = yield* folding(3000, (apply) => (page) => {
          if (late.length === 3) {
            return apply(page);
          }
          return Effect.gen(function* () {
            late.push(yield* Effect.forkDetach(apply(page)));
            return yield* refusing("08006");
          });
        });
        expect(yield* untilCaughtUp(run)).not.toBeNull();
        yield* Effect.forEach(late, Fiber.await);
        expect(late).toHaveLength(3);
        yield* expectCounted(3000);
      }),
    60_000,
  );

  it.effect(
    "never sets a row aside when that row alone is refused",
    () =>
      Effect.gen(function* () {
        let refused = true;
        const { run, runs } = yield* folding(
          5,
          (apply) => (page) =>
            refused && page.next.offset !== 1 ? refusing("53200") : apply(page),
        );
        for (let count = 0; count < 12; count += 1) {
          expect(yield* run).toBe("failed");
        }
        expect(runs.at(-1)).toEqual([1]);
        yield* expectCounted(1);
        const blocked = yield* portableSql(yield* guideQuery);
        expect(blocked).toMatchObject([{ failures: 12 }]);
        expect(JSON.stringify(blocked)).toContain("refused");
        refused = false;
        expect(yield* untilCaughtUp(run)).not.toBeNull();
        yield* expectCounted(5);
      }),
    60_000,
  );
});
