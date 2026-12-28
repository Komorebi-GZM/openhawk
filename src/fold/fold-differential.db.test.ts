import { expect, it } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";

import { D1, Postgres, TestDatabase } from "../server/testing/databases.ts";
import {
  foldSteps,
  statementsForProjects,
} from "../server/testing/fold-generator.ts";
import type { Step } from "../server/testing/fold-generator.ts";
import { foldState } from "../server/testing/fold-state.ts";
import { Fold } from "./fold.ts";
import type { FoldOutcome } from "./fold.ts";

const SEEDS = 12;
const FIRST_SEED = 1;
const STEPS = 60;

const open = (database: typeof D1) =>
  Effect.gen(function* () {
    const held = yield* Layer.build(database);
    const { layer } = yield* Effect.provideContext(TestDatabase, held);
    const services = yield* Layer.build(layer);
    return <Value, Failure>(
      effect: Effect.Effect<Value, Failure, Fold | TestDatabase>,
    ) =>
      effect.pipe(Effect.provideContext(services), Effect.provideContext(held));
  });

const summary = (outcome: FoldOutcome) =>
  Predicate.isTagged(outcome, "Applied")
    ? outcome.quarantined.map(({ projectId, rows, sqlstate, error }) => ({
        projectId,
        rows,
        sqlstate,
        error,
      }))
    : "cursor moved";

const take = (step: Step) =>
  Effect.gen(function* () {
    const fold = yield* Fold;
    if (step.kind === "statement") {
      const current = yield* TestDatabase;
      yield* current.run(step.statement);
      return null;
    }
    return step.kind === "page"
      ? yield* fold.applyPage(step.page).pipe(
          Effect.map((outcome) => summary(outcome)),
          Effect.catchTag("FoldFailed", ({ state }) =>
            Effect.succeed(`failed ${state}`),
          ),
        )
      : yield* fold.apply(step.command);
  });

const unordered = (result: unknown): unknown => {
  if (Array.isArray(result)) {
    return result.map((item) => JSON.stringify(item)).toSorted();
  }
  return typeof result === "object" && result !== null && "sessions" in result
    ? { ...result, sessions: unordered(result.sessions) }
    : result;
};

it.live(
  "leaves D1 and Postgres with the same rows after every generated step",
  () =>
    Effect.gen(function* () {
      const databases = yield* Effect.forEach([Postgres, D1], open);
      for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
        const since = Date.now();
        const steps = foldSteps(seed, since);
        for (const on of databases) {
          yield* on(
            Effect.flatMap(TestDatabase, (current) =>
              Effect.andThen(
                current.empty,
                Effect.forEach(statementsForProjects(since), current.run),
              ),
            ),
          );
        }
        for (let index = 0; index < STEPS; index += 1) {
          const step = steps.next();
          const [postgres, d1] = yield* Effect.forEach(
            databases,
            (on) =>
              on(
                Effect.gen(function* () {
                  const result = yield* take(step);
                  return {
                    result: unordered(result),
                    state: yield* foldState(since),
                  };
                }),
              ),
            { concurrency: 2 },
          );
          const label = `seed ${seed} step ${index} ${step.kind}`;
          expect(d1?.result, label).toEqual(postgres?.result);
          for (const [table, rows] of Object.entries(postgres?.state ?? {})) {
            expect(d1?.state[table], `${label} ${table}`).toEqual(rows);
          }
          if (step.kind === "page" && Array.isArray(postgres?.result)) {
            steps.committed(step.page);
          }
        }
      }
    }).pipe(Effect.scoped),
  600_000,
);
