import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { Fold } from "../../fold/fold.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import {
  BEFORE,
  event,
  foldAll,
  settled,
  statusOf,
  step,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { overlapped } from "../testing/overlapped.ts";
import { seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";

const flags = {
  deleteEvents: true,
  deleteRecordings: false,
  keepPerson: false,
};

const remove = (projectId: number, distinctId: string) =>
  Effect.flatMap(Fold, (fold) =>
    fold.apply({
      _tag: "DeletePersons",
      projectId,
      target: { distinctIds: [distinctId] },
      flags,
    }),
  );

const erased = (token: string) =>
  Effect.gen(function* () {
    const lake = eventLake();
    const { id } = yield* addProject(token);
    const kept = event("somebody", BEFORE, id);
    yield* lake.append([kept, event("gone", BEFORE, id)]);
    yield* foldAll(lake);
    yield* remove(id, "gone");
    yield* settled(lake);
    yield* lake.expire;
    yield* settled(lake);
    expect(yield* statusOf(id)).toEqual([true]);
    return { lake, id, kept };
  });

onEachDatabase("an event stored after its person was erased", (it) => {
  it.effect("makes the deletion pending again, and is erased too", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_late");
      yield* lake.append([event("gone", BEFORE, id)]);
      yield* foldAll(lake);
      expect(yield* statusOf(id)).toEqual([false]);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([kept.uuid]);
      expect(yield* statusOf(id)).toEqual([false]);
      yield* lake.expire;
      yield* settled(lake);
      expect(yield* statusOf(id)).toEqual([true]);
    }),
  );

  it.effect("leaves the other deletions of its project completed", () =>
    Effect.gen(function* () {
      const { lake, id } = yield* erased("phc_others");
      yield* seedPerson(9, { project: id, ids: ["since"] });
      yield* remove(id, "since");
      yield* settled(lake);
      expect(yield* statusOf(id)).toEqual([true, true]);
      yield* lake.append([event("gone", BEFORE, id)]);
      yield* foldAll(lake);
      expect(yield* statusOf(id)).toEqual([true, false]);
    }),
  );

  it.effect("changes nothing when it came after the delete", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_new");
      const back = event("gone", new Date().toISOString(), id);
      const other = event("else", BEFORE, id);
      yield* lake.append([back, other]);
      yield* foldAll(lake);
      expect(yield* statusOf(id)).toEqual([true]);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* lake.uuids).toEqual(uuidsOf([kept, back, other]));
    }),
  );

  it.effect("is erased when its whole project was", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_project");
      const other = id + 1;
      yield* portableSql(`insert into basin_retention (project_id, deleted_at)
        values (${other}, '${BEFORE}')`);
      yield* lake.append([event("anybody", BEFORE, other)]);
      yield* foldAll(lake);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([kept.uuid]);
    }),
  );

  it.effect("counts in the round that is about to end", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_race");
      yield* lake.append([event("gone", BEFORE, id)]);
      yield* foldAll(lake);
      yield* settled(lake);
      yield* lake.expire;
      const context =
        yield* Effect.context<Effect.Services<ReturnType<typeof foldAll>>>();
      let arrives = lake
        .append([event("gone", BEFORE, id)])
        .pipe(
          Effect.andThen(foldAll(lake)),
          Effect.orDie,
          Effect.asVoid,
          Effect.provideContext(context),
        );
      const erasure = yield* EventErasure;
      let finishing = 0;
      const finish: typeof erasure.finish = (...sent) =>
        Effect.suspend(() => {
          finishing += 1;
          const first = arrives;
          arrives = Effect.void;
          return Effect.andThen(first, erasure.finish(...sent));
        });
      const last = yield* step(lake).pipe(
        Effect.repeat({ while: () => finishing === 0 }),
        Effect.provideService(EventErasure, { ...erasure, finish }),
      );
      expect(last).toBe("idle");
      expect(yield* statusOf(id)).toEqual([false]);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([kept.uuid]);
      yield* lake.expire;
      yield* settled(lake);
      expect(yield* statusOf(id)).toEqual([true]);
    }),
  );

  it.effect("counts when the rest of the event can't be read", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_unreadable");
      yield* lake.append([
        { ...event("gone", BEFORE, id), properties: "{broken" },
      ]);
      yield* foldAll(lake);
      expect(yield* statusOf(id)).toEqual([false]);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([kept.uuid]);
    }),
  );

  it.effect("is erased from a deleted project, whenever it came", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_deleted");
      const other = id + 1;
      yield* portableSql(`insert into basin_retention (project_id, deleted_at)
        values (${other}, '${new Date().toISOString()}')`);
      yield* settled(lake);
      yield* lake.expire;
      yield* settled(lake);
      const later = new Date(Date.now() + 60_000).toISOString();
      yield* lake.append([
        event("anybody", later, other),
        { ...event(" ", later, other), properties: "{broken" },
      ]);
      yield* foldAll(lake);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([kept.uuid]);
    }),
  );

  it.effect("isn't missed by a scan that is being saved", () =>
    Effect.gen(function* () {
      const { lake, id, kept } = yield* erased("phc_overlap");
      yield* seedPerson(9, { project: id, ids: ["since"] });
      yield* lake.append([event("gone", BEFORE, id)]);
      yield* remove(id, "since");
      yield* (yield* EventErasure).run({ everyMs: 0, settleMs: 0 });
      yield* overlapped(
        "lock table event_deletions in share mode",
        foldAll(lake),
        step(lake),
      );
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([kept.uuid]);
    }),
  );
});
