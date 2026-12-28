import { Effect } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { portableSql } from "./databases.ts";
import { rowsIn, settled } from "./erase-lake.ts";
import type { EraseWorld } from "./erase-world.ts";
import { PEOPLE, SHOPPER } from "./erase-world.ts";
import { overlapped } from "./overlapped.ts";

const [ANN, BOB] = PEOPLE;
const LATER_WEEKS = 5;

const newRound = Effect.gen(function* () {
  yield* (yield* EventErasure).run({ everyMs: 0, settleMs: 0 });
});

export const eraseScenes = <Failure, Services>(
  world: EraseWorld,
  calm: Effect.Effect<void, Failure, Services>,
) => {
  const { lake, model, shop, other, deletable } = world;
  const { store, remove, fold, pause, week, round, others } = world;

  const erasedOnce = Effect.gen(function* () {
    const received = Date.now();
    yield* store(shop, [ANN, SHOPPER], received, false);
    yield* fold;
    yield* pause;
    yield* remove(shop, ANN);
    yield* calm;
    return received;
  });

  const copiesOfErased = Effect.gen(function* () {
    yield* store(shop, [SHOPPER], Date.now(), false);
    const clean = others.newestCopy();
    yield* store(shop, [ANN], Date.now(), false);
    const held = others.newestCopy();
    yield* fold;
    yield* pause;
    yield* remove(shop, ANN);
    yield* calm;
    return { clean, held };
  });

  return {
    fileNamedLikeOurs: Effect.gen(function* () {
      const { held } = yield* copiesOfErased;
      others.store(`events/data/erasure-${crypto.randomUUID()}.parquet`, held);
      yield* round;
    }),
    fileReplacedOnceRead: Effect.gen(function* () {
      const { clean, held } = yield* copiesOfErased;
      const key = `events/data/${crypto.randomUUID()}.parquet`;
      others.store(key, clean);
      const isRead = Effect.map(rowsIn("event_erasure_files"), (files) =>
        files.some(
          ({ path, state }) =>
            String(path).endsWith(key) && String(state).includes('"Read"'),
        ),
      );
      while (!(yield* isRead)) {
        yield* world.oneStep;
      }
      others.store(key, held);
      yield* round;
    }),
    deletedTwiceAroundARound: Effect.gen(function* () {
      yield* store(shop, [ANN], Date.now(), false);
      yield* fold;
      yield* pause;
      yield* remove(shop, ANN, { keepPerson: true });
      yield* pause;
      yield* newRound;
      yield* pause;
      yield* remove(shop, ANN, { deleteEvents: false });
      yield* pause;
      yield* store(shop, [ANN], Date.now(), false);
      yield* fold;
      yield* pause;
      yield* remove(shop, ANN);
      yield* week;
      yield* week;
    }),
    deletedWithoutTheirEvents: Effect.gen(function* () {
      yield* store(shop, [ANN], Date.now(), false);
      yield* fold;
      yield* pause;
      yield* remove(shop, ANN, { deleteEvents: false });
      yield* week;
      yield* week;
    }),
    deletedAtTheEndOfARound: Effect.gen(function* () {
      yield* store(shop, [ANN], Date.now(), false);
      yield* fold;
      yield* pause;
      yield* remove(shop, ANN);
      yield* newRound;
      yield* portableSql(`update event_erasure_run set covers_through =
        (select max(cutoff_received_at) from basin_erasure)`);
    }),
    deletedEveryWeek: Effect.gen(function* () {
      yield* store(other, [BOB], Date.now(), false);
      yield* fold;
      yield* pause;
      yield* remove(other, BOB);
      const due = model.due();
      for (let count = 1; count <= LATER_WEEKS; count += 1) {
        const newcomer = `week-${count}@shop.test`;
        yield* store(shop, [newcomer, SHOPPER], Date.now(), false);
        yield* fold;
        yield* pause;
        yield* remove(shop, newcomer);
        yield* week;
      }
      return due;
    }),
    lateAndUnreadable: Effect.gen(function* () {
      const received = yield* erasedOnce;
      yield* store(shop, [ANN], received, true);
      yield* fold;
    }),
    lateWhileAScanIsSaved: Effect.gen(function* () {
      const received = yield* erasedOnce;
      yield* remove(other, "nobody@shop.test");
      yield* store(shop, [ANN], received, false);
      yield* newRound;
      yield* overlapped(
        "lock table event_deletions in share mode",
        fold,
        settled(world.erased),
      );
    }),
    uploadThatLandsLate: Effect.gen(function* () {
      const received = yield* erasedOnce;
      yield* world.startUpload(shop, [ANN], received, false);
      yield* round;
      yield* others.commitUpload;
      yield* round;
      yield* week;
    }),
    lateInADeletedProject: Effect.gen(function* () {
      yield* world.removeProject;
      yield* calm;
      yield* store(deletable, [SHOPPER], Date.now(), false);
      yield* fold;
    }),
    mergeThatFailsLate: Effect.gen(function* () {
      const received = Date.now();
      yield* store(shop, [ANN], received, false);
      yield* store(other, [BOB], received, false);
      yield* fold;
      const fails = yield* others.slowMerge;
      yield* pause;
      yield* remove(shop, ANN);
      yield* calm;
      yield* fails;
      yield* week;
      yield* remove(other, BOB);
      yield* week;
      yield* week;
    }),
    mergeThatFailed: Effect.gen(function* () {
      yield* store(shop, PEOPLE, Date.now(), false);
      yield* fold;
      yield* others.failedMerge(4);
      yield* pause;
      yield* Effect.forEach(PEOPLE, (person) => remove(shop, person));
      yield* week;
      yield* week;
    }),
    commitThatFailed: Effect.gen(function* () {
      yield* store(shop, [ANN, ANN, ANN, ANN, SHOPPER], Date.now(), false);
      yield* store(shop, [SHOPPER, SHOPPER], Date.now(), false);
      yield* fold;
      yield* pause;
      yield* remove(shop, ANN);
      world.failNext("commit");
      yield* round;
      yield* fold;
      yield* lake.expire;
      yield* round;
    }),
  };
};
