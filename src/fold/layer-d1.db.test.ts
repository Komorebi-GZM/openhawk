import { expect, layer } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { adjustWhenSleeping } from "../server/testing/clock.ts";
import {
  Database,
  deleteAnn,
  fold,
  foldObject,
  reset,
  rows,
} from "../server/testing/d1-fold.ts";
import { event, position } from "../server/testing/fold-pages.ts";
import type { CommandReply } from "./fold-stub.ts";
import { FoldThroughObject } from "./fold-stub.ts";
import { Fold } from "./fold.ts";
import { failureOf } from "./layer-d1-failures.ts";

const APPLIED = { _tag: "Applied", quarantined: [] };
const MOVED = { _tag: "CursorMoved" };
const visits = rows("select sum(count) as count from event_counts");

layer(Database, { excludeTestServices: true })("The fold on D1", (it) => {
  it.effect(
    "folds again when another object deletes a person between its read and its write",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const other = yield* foldObject();
        yield* fold(other, null, 1, [event(1, "visit", "ann")]);
        let calls = 0;
        const raced = yield* foldObject((batch) => (statements) => {
          calls += 1;
          return calls === 1
            ? Effect.tap(batch(statements), () =>
                Effect.orDie(deleteAnn(other)),
              )
            : batch(statements);
        });
        const outcome = yield* fold(raced, 1, 2, [
          event(2, "visit", "ann"),
          event(3, "visit", "bob"),
        ]);
        expect(outcome).toEqual(APPLIED);
        expect(calls).toBe(4);
        expect(yield* visits).toEqual([{ count: 2 }]);
        expect(
          yield* rows("select distinct_id from person_distinct_ids"),
        ).toEqual([{ distinct_id: "bob" }]);
      }),
  );

  it.effect("commits a page once when two objects fold it together", () =>
    Effect.gen(function* () {
      yield* reset;
      const objects = yield* Effect.all([foldObject(), foldObject()]);
      for (let page = 0; page < 10; page += 1) {
        const outcomes = yield* Effect.forEach(
          objects,
          (object) =>
            fold(object, page === 0 ? null : page, page + 1, [
              event(page * 2, "visit", `new-${page}`),
              event(page * 2 + 1, "visit", "ann"),
            ]),
          { concurrency: 2 },
        );
        expect(outcomes).toHaveLength(2);
        expect(outcomes).toEqual(expect.arrayContaining([APPLIED, MOVED]));
      }
      expect(yield* visits).toEqual([{ count: 20 }]);
      expect(yield* rows("select state from basin_cursor")).toEqual([
        { state: JSON.stringify(position(10)) },
      ]);
    }),
  );

  it.effect("goes on from a cursor that another version added a field to", () =>
    Effect.gen(function* () {
      yield* reset;
      const object = yield* foldObject();
      yield* fold(object, null, 1, [event(1, "visit", "ann")]);
      yield* rows(
        "update basin_cursor set state = json_set(state, '$.added', 'x')",
      );
      expect(yield* fold(object, 1, 2, [event(2, "visit", "bob")])).toEqual(
        APPLIED,
      );
      expect(yield* visits).toEqual([{ count: 2 }]);
      expect(yield* rows("select state from basin_cursor")).toEqual([
        { state: JSON.stringify(position(2)) },
      ]);
    }),
  );

  it.effect.each([
    "D1 DB storage operation exceeded timeout which caused object to be reset.",
    "D1 DB exceeded its CPU time limit and was reset.",
  ])("tells the fold that it ran out of time after %s", (message) =>
    Effect.gen(function* () {
      yield* reset;
      const cause = new Error(message);
      const object = yield* foldObject(
        () => () =>
          Effect.fail(
            new SqlError({ reason: new UnknownError({ cause, message }) }),
          ),
      );
      expect(
        yield* Effect.flip(fold(object, null, 1, [event(1, "visit", "ann")])),
      ).toMatchObject({ state: "57014" });
    }),
  );

  it.effect("folds again after a batch that D1 never answers", () =>
    Effect.gen(function* () {
      yield* reset;
      let calls = 0;
      const object = yield* foldObject((batch) => (statements) => {
        calls += 1;
        return calls === 1 ? Effect.never : batch(statements);
      });
      const page = fold(object, null, 1, [event(1, "visit", "ann")]);
      const failure = yield* Effect.gen(function* () {
        const folding = yield* Effect.forkChild(Effect.flip(page));
        yield* adjustWhenSleeping("1 minute");
        return yield* Fiber.join(folding);
      }).pipe(Effect.provide(TestClock.layer()));
      expect(failure.state).toBe("57014");
      expect(failure.message).toContain("the query took longer than 60000 ms");
      expect(yield* page).toEqual(APPLIED);
    }),
  );

  it.effect.each([
    ["the page's reads are never answered", 1, false, APPLIED],
    ["its writes arrive but aren't answered", 2, false, MOVED],
    ["its writes arrive after the next try", 2, true, APPLIED],
  ] as const)(
    "ends as soon as it is stopped, and counts once when %s",
    ([, hanging, late, next]) =>
      Effect.gen(function* () {
        yield* reset;
        let calls = 0;
        const reached = yield* Deferred.make<Effect.Effect<unknown, unknown>>();
        const object = yield* foldObject((batch) => (statements) => {
          calls += 1;
          const sent = batch(statements);
          return calls === hanging
            ? Effect.andThen(
                late ? Effect.void : sent,
                Effect.andThen(Deferred.succeed(reached, sent), Effect.never),
              )
            : sent;
        });
        const page = fold(object, null, 1, [event(1, "visit", "ann")]);
        const { sent, stopped } = yield* Effect.gen(function* () {
          const folding = yield* page.pipe(
            Effect.timeout("10 seconds"),
            Effect.flip,
            Effect.forkChild,
          );
          const held = yield* Deferred.await(reached);
          yield* adjustWhenSleeping("10 seconds");
          return { sent: held, stopped: yield* Fiber.join(folding) };
        }).pipe(Effect.provide(TestClock.layer()));
        expect(stopped).toMatchObject({ _tag: "TimeoutError" });
        expect(yield* page).toEqual(next);
        if (late) {
          expect(failureOf(yield* Effect.flip(sent))).toMatchObject({
            _tag: "FoldConflict",
          });
        }
        expect(yield* visits).toEqual([{ count: 1 }]);
        expect(yield* rows("select state from basin_cursor")).toEqual([
          { state: JSON.stringify(position(1)) },
        ]);
      }),
  );

  it.effect(
    "sends commands to the fold object and brings their results back",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const object = yield* foldObject();
        yield* fold(object, null, 1, [event(1, "visit", "ann")]);
        const remote = yield* Fold.pipe(
          Effect.provide(
            FoldThroughObject(() => ({
              apply: (command) =>
                Effect.runPromise(
                  object.apply(structuredClone(command)).pipe(
                    Effect.map((result) => ({ ok: true, result }) as const),
                    Effect.orDie,
                  ),
                ).then((reply): CommandReply => structuredClone(reply)),
            })),
            { local: true },
          ),
        );
        expect(yield* deleteAnn(remote)).toEqual({ found: 1, sessions: [] });
        const unreachable = yield* Fold.pipe(
          Effect.provide(
            FoldThroughObject(() => ({
              apply: () =>
                Promise.reject(new Error("Network connection lost.")),
            })),
            { local: true },
          ),
        );
        const failure = yield* Effect.flip(deleteAnn(unreachable));
        expect(failure).toMatchObject({ reason: { _tag: "ConnectionError" } });
      }),
  );
});
