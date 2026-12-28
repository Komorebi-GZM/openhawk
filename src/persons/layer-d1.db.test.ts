import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Layer } from "effect";

import { D1 } from "../db/d1.ts";
import { ScanUnfinished, UnreadablePattern } from "../db/failure.ts";
import {
  changedBetweenReads,
  Database,
  fold,
  foldObject,
  onceD1Answers,
  reset,
  rows,
  slowPattern,
} from "../server/testing/d1-fold.ts";
import { event } from "../server/testing/fold-pages.ts";
import { personId } from "../server/testing/persons.ts";
import { PersonsD1 } from "./layer-d1.ts";
import { Persons } from "./persons.ts";

const planOf = (pk: number, plan: string) =>
  `update persons set properties = '{"plan": "${plan}"}' where pk = ${pk}`;

const changedOnce = (reads: number) =>
  reads === 1 ? planOf(3, "free") : undefined;

const alwaysChanging = (reads: number) =>
  planOf(3, reads % 2 === 1 ? "free" : "pro");

const paying = (change: (reads: number) => string | undefined) =>
  Effect.gen(function* () {
    yield* reset;
    yield* rows(`insert into persons (id, pk, project_id, properties,
      created_at, root_distinct_id, root_generation)
      select '${personId(0).slice(0, 35)}' || value, value, 1,
        '{"plan": "pro"}', '2026-12-0' || value || 'T00:00:00.000Z',
        'user-' || value, 0 from json_each('[1, 2, 3]')`);
    const persons = yield* Persons.pipe(
      Effect.provide(
        PersonsD1.pipe(Layer.provide(changedBetweenReads(change))),
        { local: true },
      ),
    );
    const found = yield* persons.page(1, {
      distinctId: undefined,
      email: undefined,
      search: undefined,
      properties: [{ key: "plan", value: "pro" }],
      limit: 2,
      offset: 0,
    });
    return found.map(({ pk }) => pk);
  });

const CROWD = 4500;

const keysWhileMerging = (mergedAfter: number) =>
  Effect.gen(function* () {
    yield* reset;
    const other = yield* foldObject();
    yield* fold(other, null, 1, [
      event(1, "visit", "m"),
      event(2, "$create_alias", "m", { alias: "a-first" }),
      event(3, "$create_alias", "m", { alias: "z-last" }),
      event(4, "visit", "n"),
    ]);
    yield* rows(`insert into persons (id, pk, project_id, created_at,
      root_distinct_id, root_generation)
      with recursive numbers(n) as (select 1
        union all select n + 1 from numbers where n < ${CROWD})
      select printf('00000000-0000-4000-9000-%012d', n), n, 1,
        '2026-12-01T00:00:00.000Z', 'c-' || n, 0 from numbers`);
    yield* rows(`insert into person_distinct_ids
      (project_id, distinct_id, person_id, seq)
      select 1, root_distinct_id, id, pk from persons
      where root_distinct_id like 'c-%'`);
    const { batch, db, rows: read } = yield* D1;
    let reads = 0;
    const persons = yield* Persons.pipe(
      Effect.provide(
        PersonsD1.pipe(
          Layer.provide(
            Layer.succeed(D1, {
              batch,
              db,
              rows: (row, query) =>
                Effect.tap(read(row, query), () => {
                  reads += 1;
                  return reads === mergedAfter
                    ? Effect.orDie(
                        fold(other, 1, 2, [
                          event(5, "$merge_dangerously", "n", { alias: "m" }),
                        ]),
                      )
                    : Effect.void;
                }),
            }),
          ),
        ),
        { local: true },
      ),
    );
    const entries = yield* persons.keyEntries(1, 100);
    return entries.map(({ distinctId, key }) => [distinctId, key]);
  });

const having = (value: string | string[]) => ({
  distinctId: undefined,
  email: undefined,
  search: undefined,
  properties: [{ key: "bio", value, operator: "regex" as const }],
});

const asking = <Value, Failure>(
  ask: (persons: Persons["Service"]) => Effect.Effect<Value, Failure>,
) =>
  onceD1Answers(
    Effect.flatMap(
      Persons.pipe(Effect.provide(PersonsD1, { local: true })),
      ask,
    ),
  );

const testing = (value: string | string[]) =>
  asking((persons) => persons.count(1, having(value)));

const biographies = Effect.gen(function* () {
  yield* reset;
  yield* rows(`insert into persons (id, pk, project_id, properties,
    created_at, root_distinct_id, root_generation)
    with recursive numbers(n) as (select 1
      union all select n + 1 from numbers where n < 150)
    select printf('00000000-0000-4000-9000-%012d', n), n, 1,
      '{"bio": "${slowPattern.text}"}', '2026-12-01T00:00:00.000Z',
      'c-' || n, 0 from numbers`);
});

layer(Database, { excludeTestServices: true })("Persons on D1", (it) => {
  it.effect("fill the page when a match changes between two reads", () =>
    Effect.gen(function* () {
      expect(yield* paying(changedOnce)).toEqual([2, 1]);
    }),
  );

  it.effect("fail when the matches never stop changing", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(paying(alwaysChanging))).toMatchObject({
        reason: { _tag: "SerializationError" },
      });
    }),
  );

  it.effect.each([1, 2, 3, 4])(
    "give one person one key when a merge lands after read %i",
    (mergedAfter) =>
      Effect.gen(function* () {
        expect(yield* keysWhileMerging(mergedAfter)).toEqual([
          ["a-first", "d:n"],
          ["m", "d:n"],
          ["z-last", "d:n"],
        ]);
      }),
  );

  it.effect(
    "stop after four seconds of matching a slow pattern",
    () =>
      Effect.gen(function* () {
        yield* biographies;
        const before = yield* Clock.currentTimeMillis;
        expect(yield* Effect.flip(testing(slowPattern.value))).toEqual(
          new ScanUnfinished(),
        );
        expect((yield* Clock.currentTimeMillis) - before).toBeLessThan(8000);
      }),
    60_000,
  );

  it.effect("match a large pattern that is quick", () =>
    Effect.gen(function* () {
      yield* biographies;
      expect(yield* testing("(?:[a-z ]{0,30}){0,30} fox")).toBe(150);
    }),
  );

  it.effect("match a quick pattern before a large one that isn't needed", () =>
    Effect.gen(function* () {
      yield* biographies;
      yield* rows(`update persons set properties =
        json_object('bio', 'a' || replace(hex(zeroblob(150000)), '0', 'x')) where pk = 1`);
      expect(yield* testing(["^a", "b".repeat(1000)])).toBe(1);
    }),
  );

  it.effect("stop matching a slow pattern once the page is full", () =>
    Effect.gen(function* () {
      yield* biographies;
      yield* rows(`update persons set properties =
        json_object('bio', printf('%.*c', 1000, 'x') || 'X') where pk = 150`);
      const page = yield* asking((persons) =>
        persons.page(1, { ...having(slowPattern.value), limit: 1, offset: 0 }),
      );
      expect(page.map(({ pk }) => String(pk))).toEqual(["150"]);
    }),
  );

  it.effect("refuse patterns that are too large together", () =>
    Effect.gen(function* () {
      yield* reset;
      const large = `(?:${"[a-z ]".repeat(15)}){1000}`;
      expect(yield* testing([large])).toBe(0);
      const failure = yield* Effect.flip(
        testing(Array.from({ length: 2 }, () => large)),
      );
      expect(failure).toBeInstanceOf(UnreadablePattern);
    }),
  );

  it.effect("give a person their own key when no merge lands", () =>
    Effect.gen(function* () {
      expect(yield* keysWhileMerging(0)).toEqual([
        ["a-first", "d:m"],
        ["z-last", "d:m"],
      ]);
    }),
  );
});
