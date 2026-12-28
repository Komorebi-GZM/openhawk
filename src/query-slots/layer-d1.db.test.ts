import { setTimeout } from "node:timers/promises";

import { expect, it as test, layer } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect, Fiber, Layer } from "effect";

import { D1, d1ClientLayer, within } from "../db/d1.ts";
import { migratedD1, watchedD1 } from "../server/testing/databases.ts";
import { contend, leasingAll } from "../server/testing/query-slots.ts";
import { QuerySlotsD1 } from "./layer-d1.ts";
import { QuerySlots } from "./query-slots.ts";

const abandon = (slot: number, projectId: number) =>
  Effect.flatMap(D1, ({ batch }) =>
    batch([
      sql`insert into query_slots (project_id, lane, slot, holder, expires_at)
        values (${projectId}, 'sql', ${slot}, ${`gone-${slot}`},
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '1 minute'))`,
    ]),
  );

const endLease = Effect.flatMap(D1, ({ batch }) =>
  batch([
    sql`update query_slots set expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  ]),
);

const Slots = QuerySlotsD1.pipe(
  Layer.provideMerge(Layer.unwrap(Effect.map(migratedD1, d1ClientLayer))),
);

layer(Slots, { excludeTestServices: true })(
  "a D1 query slot whose holder died",
  (it) => {
    it.effect("stays taken until its lease ends", () =>
      Effect.gen(function* () {
        yield* Effect.forEach([0, 1, 2], (slot) => abandon(slot, 1));
        expect(yield* contend("sql", [1])).toMatchObject({
          admitted: [],
          refused: ["project"],
        });
        expect(yield* contend("sql", [2, 3])).toMatchObject({
          admitted: [expect.any(Number)],
          refused: ["pool"],
        });
        yield* endLease;
        expect((yield* contend("sql", [1, 1, 1, 1])).admitted).toEqual([
          1, 1, 1,
        ]);
      }),
    );

    it.effect("stays taken while a timed-out query may still be running", () =>
      Effect.gen(function* () {
        const slots = yield* QuerySlots;
        const timedOut = Effect.exit(
          slots.within("sql", 1, Effect.never.pipe(within(10))),
        );
        const failed = Effect.exit(slots.within("sql", 1, Effect.fail("no")));
        yield* Effect.all([failed, failed, failed, failed]);
        yield* Effect.all([timedOut, timedOut, timedOut]);
        expect(yield* contend("sql", [1])).toMatchObject({
          admitted: [],
          refused: ["project"],
        });
        yield* endLease;
        expect((yield* contend("sql", [1])).admitted).toEqual([1]);
      }),
    );

    it.effect("stays taken until a cancelled query's statement ends", () =>
      Effect.gen(function* () {
        const slots = yield* QuerySlots;
        const statement = Promise.withResolvers<void>();
        const started = [1, 2].map(() => Promise.withResolvers<void>());
        const running = yield* Effect.forEach(started, ({ resolve }) =>
          Effect.forkChild(
            slots.within(
              "person",
              1,
              Effect.promise(async () => {
                resolve();
                return statement.promise;
              }),
            ),
          ),
        );
        yield* Effect.promise(async () =>
          Promise.all(started.map(({ promise }) => promise)),
        );
        const cancelled = yield* Effect.forkChild(
          Effect.forEach(running, Fiber.interrupt, { concurrency: 2 }),
        );
        yield* Effect.sleep(50);
        expect((yield* contend("person", [1])).refused).toEqual(["project"]);
        statement.resolve();
        yield* Fiber.join(cancelled);
        expect((yield* contend("person", [1])).admitted).toEqual([1]);
      }),
    );
  },
);

test.live("a full D1 claim writes no rows", () =>
  Effect.gen(function* () {
    const { database, seen } = yield* watchedD1(() => Promise.resolve());
    yield* Effect.gen(function* () {
      const held = yield* leasingAll("api", 1, 3);
      expect(held.admitted).toBe(3);
      const before = seen.rowsWritten;
      expect(before).toBeGreaterThan(0);
      expect((yield* leasingAll("api", 1, 5)).admitted).toBe(0);
      expect(seen.rowsWritten).toBe(before);
      yield* held.finish;
    }).pipe(Effect.provide(database));
  }),
);

test.live(
  "a slow D1 is written once to claim a slot and once to free it",
  () =>
    Effect.gen(function* () {
      const { database, seen } = yield* watchedD1(() => setTimeout(1000));
      yield* Effect.flatMap(QuerySlots, ({ leased }) =>
        leased("app", 1, Effect.sleep("6 seconds")),
      ).pipe(Effect.provide(database));
      expect(seen.batches).toBe(2);
    }),
  15_000,
);

test.live("a D1 claim whose reply was lost takes one slot", () =>
  Effect.gen(function* () {
    const { database, db } = yield* watchedD1(async (batches) => {
      if (batches === 1) {
        throw new Error("D1_ERROR: Network connection lost.");
      }
    });
    yield* Effect.gen(function* () {
      const held = yield* leasingAll("api", 1, 1);
      expect(held.admitted).toBe(1);
      const { results } = yield* Effect.promise(() =>
        db.prepare("select slot from query_slots").all(),
      );
      expect(results).toHaveLength(1);
      yield* held.finish;
    }).pipe(Effect.provide(database));
  }),
);
