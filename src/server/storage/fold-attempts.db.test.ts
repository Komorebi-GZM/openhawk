import { expect } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { Fold, FoldFailed } from "../../fold/fold.ts";
import { failureOf } from "../../fold/layer-d1-failures.ts";
import type { FoldPage } from "../../fold/page.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { memoryAttempts } from "../testing/fold-attempts.ts";
import { eventColumns, foldLake, parquetFile } from "../testing/fold-lake.ts";
import { stored } from "../testing/fold-records.ts";
import { addProject } from "../testing/projects.ts";
import { consumeBasin, consumeBasinUncounted } from "./basin-consumer.ts";
import { EventTables } from "./event-tables.ts";
import { FoldAttempts } from "./fold-attempts.ts";

const ROWS = 3000;
const STOPPING_ROW = 2500;
const STOPPING_PROJECT = 2;
const MOST_RUNS = 20;
const CAUGHT_UP = "caught up to pinned snapshot";

const lakeWithStoppingRow = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* addProject("phc_b");
  const { metadata, table } = yield* Effect.promise(() =>
    foldLake([
      [
        parquetFile(ROWS, {
          ...eventColumns(0),
          project_id: (index) =>
            index === STOPPING_ROW ? BigInt(STOPPING_PROJECT) : 1n,
        }),
      ],
    ]),
  );
  return EventTables.of({
    events: Effect.succeed({ ...table, load: Effect.succeed(metadata) }),
    identityBuilds: Effect.die("the fold builds no identities"),
  });
});

const foldsStoppingRow = (page: FoldPage) =>
  page.projects.some(
    (project) => project.id === STOPPING_PROJECT && "captured" in project,
  );

const caughtUp = <Failure, Requirements>(
  run: Effect.Effect<string, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const runs: string[] = [];
    while (runs.length < MOST_RUNS && !runs.includes(CAUGHT_UP)) {
      runs.push(yield* run);
    }
    expect(runs.at(-1)).toBe(CAUGHT_UP);
    return runs;
  });

const setsAsideStoppingRow = <Failure, Requirements>(
  run: Effect.Effect<string, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    yield* caughtUp(run);
    expect(
      yield* stored("select project_id, event, count from event_counts"),
    ).toEqual([{ project_id: 1, event: "click", count: ROWS - 1 }]);
    expect(
      yield* stored(
        "select project_id, rows, error from basin_fold_quarantine",
      ),
    ).toEqual([
      {
        project_id: STOPPING_PROJECT,
        rows: 1,
        error:
          "The fold was stopped or ran out of time each time it folded this row",
      },
    ]);
  });

const failing = (
  state: string,
  took: Duration.Input,
  failsUntilRun = Number.POSITIVE_INFINITY,
) =>
  Effect.gen(function* () {
    const tables = yield* lakeWithStoppingRow;
    const fold = yield* Fold;
    const reached = yield* Queue.unbounded<number>();
    const sizes: number[] = [];
    let runs = 0;
    const limited = Fold.of({
      ...fold,
      applyPage: (page) =>
        foldsStoppingRow(page) && runs < failsUntilRun
          ? Queue.offer(
              reached,
              page.projects.reduce((total, { rows }) => total + rows, 0),
            ).pipe(
              Effect.andThen(Effect.sleep(took)),
              Effect.andThen(new FoldFailed({ state, message: "failed" })),
            )
          : fold.applyPage(page),
    });
    const attempts = memoryAttempts();
    const run = Effect.gen(function* () {
      runs += 1;
      const folding = yield* consumeBasin().pipe(
        Effect.match({
          onFailure: () => "failed",
          onSuccess: ({ status }) => status,
        }),
        Effect.provideService(Fold, limited),
        Effect.provideService(FoldAttempts, attempts),
        Effect.provideService(EventTables, tables),
        Effect.forkChild,
      );
      for (;;) {
        const next = yield* Effect.raceFirst(
          Fiber.join(folding),
          Queue.take(reached),
        );
        if (typeof next === "string") {
          return next;
        }
        sizes.push(next);
        yield* adjustWhenSleeping(took);
      }
    }).pipe(Effect.provide(TestClock.layer()));
    return { run, sizes };
  });

onEachDatabase("A fold that is stopped while it folds a page", (it) => {
  it.effect(
    "sets aside only the row that stops it, and folds the rest",
    () =>
      Effect.gen(function* () {
        const tables = yield* lakeWithStoppingRow;
        const fold = yield* Fold;
        const attempts = memoryAttempts();
        let folding = 0;
        yield* setsAsideStoppingRow(
          Effect.gen(function* () {
            expect(folding).toBe(0);
            const reached = yield* Deferred.make<string>();
            const stopping = Fold.of({
              ...fold,
              applyPage: (page) =>
                foldsStoppingRow(page)
                  ? Effect.acquireUseRelease(
                      Effect.sync(() => {
                        folding += 1;
                      }),
                      () =>
                        Effect.andThen(
                          Deferred.succeed(reached, "stopped"),
                          Effect.never,
                        ),
                      () =>
                        Effect.sync(() => {
                          folding -= 1;
                        }),
                    )
                  : fold.applyPage(page),
            });
            const run = yield* consumeBasinUncounted().pipe(
              Effect.match({
                onFailure: () => "stopped",
                onSuccess: ({ status }) => status,
              }),
              Effect.provideService(Fold, stopping),
              Effect.provideService(FoldAttempts, attempts),
              Effect.provideService(EventTables, tables),
              Effect.forkChild,
            );
            const first = yield* Effect.raceFirst(
              Fiber.join(run),
              Deferred.await(reached),
            );
            if (first === "stopped") {
              yield* adjustWhenSleeping("2 minutes");
            }
            return yield* Fiber.join(run);
          }).pipe(Effect.provide(TestClock.layer())),
        );
      }),
    60_000,
  );

  it.effect.each([
    "D1 DB exceeded its CPU time limit and was reset.",
    "D1 DB storage operation exceeded timeout which caused object to be reset.",
    "the query took longer than 60000 ms",
  ])(
    "sets aside only the row whose page the database stops: %s",
    (message) =>
      Effect.gen(function* () {
        const { state } = yield* Effect.flip(
          Effect.catchTags(Effect.fail(failureOf(new Error(message))), {
            FoldConflict: Effect.die,
            FoldProbed: Effect.die,
          }),
        );
        expect(state).toBe("57014");
        const { run } = yield* failing(state, "1 second");
        yield* setsAsideStoppingRow(run);
      }),
    60_000,
  );

  it.effect.each(["08006", "40001", "no SQLSTATE"])(
    "folds smaller pages after slow failures with %s, and every row once they end",
    (state) =>
      Effect.gen(function* () {
        const { run, sizes } = yield* failing(state, "70 seconds", 15);
        yield* caughtUp(run);
        expect(sizes.at(-1)).toBe(1);
        expect(
          yield* stored(
            "select project_id, event, count from event_counts order by project_id",
          ),
        ).toEqual([
          { project_id: 1, event: "click", count: ROWS - 1 },
          { project_id: STOPPING_PROJECT, event: "click", count: 1 },
        ]);
        expect(
          yield* stored("select project_id from basin_fold_quarantine"),
        ).toEqual([]);
      }),
    60_000,
  );
});
