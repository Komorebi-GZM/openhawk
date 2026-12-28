import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import { Projects } from "../../projects/projects.ts";
import {
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../testing/databases.ts";
import {
  AFTER,
  BEFORE,
  CUTOFF,
  OTHER,
  SECRET,
  deletePerson,
  event,
  mixedDay,
  rowsIn,
  settled,
  statusOf,
  step,
  sweep,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eraseModel } from "../testing/erase-model.ts";
import { eventLake } from "../testing/event-lake.ts";
import { drain, uuids } from "../testing/fold-lake.ts";
import { addProject } from "../testing/projects.ts";

onEachDatabase("erasing deleted events", (it) => {
  it.effect(
    "removes only the deleted person's events, and says so once the old files are gone",
    () =>
      Effect.gen(function* () {
        const lake = eventLake();
        const { kept, rows } = mixedDay();
        const untouched = [event("somebody"), event("else")];
        yield* lake.append(rows);
        yield* lake.append(untouched);
        yield* deletePerson();
        expect(yield* settled(lake)).toBe("waiting");
        expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...untouched]));
        expect(yield* statusOf()).toEqual([false]);
        expect(yield* settled(lake)).toBe("waiting");
        yield* lake.expire;
        expect(yield* settled(lake)).toBe("idle");
        expect(yield* statusOf()).toEqual([true]);
        expect(yield* settled(lake)).toBe("idle");
      }),
  );

  it.effect("keeps the microseconds of the other events", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const model = eraseModel(lake);
      const rows = [event(SECRET), { ...event("somebody"), micros: 7n }];
      yield* lake.append(rows);
      model.sent(rows);
      yield* deletePerson();
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toHaveLength(1);
      expect((yield* model.lost).changed).toBe(0);
    }),
  );

  it.effect("leaves no trace of the person in any file", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      yield* lake.append([event("aa"), event(SECRET), event("zz")]);
      yield* deletePerson();
      yield* settled(lake);
      expect(lake.holding(SECRET)).not.toEqual([]);
      yield* lake.expire;
      yield* settled(lake);
      expect(
        lake.holding(SECRET).filter((path) => path.endsWith(".parquet")),
      ).toEqual([]);
      const [file] = yield* lake.live;
      expect(JSON.stringify(file?.lower_bounds)).not.toContain("erased@");
      expect(Number(file?.record_count)).toBe(2);
    }),
  );

  it.effect("removes a file that holds nothing else", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const kept = [event("somebody")];
      yield* lake.append([event(SECRET), event(SECRET)]);
      yield* lake.append(kept);
      yield* deletePerson();
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("removes everything a deleted project sent", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const kept = [event("somebody"), event(SECRET)];
      yield* lake.append([
        ...kept,
        event("anybody", BEFORE, 7),
        event("anybody", AFTER, 7),
      ]);
      yield* portableSql(
        `insert into basin_retention (project_id, deleted_at) values (7, '${CUTOFF}')`,
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("erases a project deleted long before its purge ran", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_gone");
      const other = id + 1;
      const kept = [event("somebody", BEFORE, other)];
      yield* lake.append([
        ...kept,
        event(SECRET, BEFORE, other),
        event("anybody", BEFORE, id),
      ]);
      yield* (yield* Projects).markDeleting(id);
      yield* deletePerson(other);
      const deletedWith = (cutoffs: string) => `update basin_erasure
        set cutoff_received_at = p.deleting_at, event_cutoffs = ${cutoffs}
        from projects p where p.id = ${id}`;
      yield* dialectSql({
        postgres: deletedWith("array[p.deleting_at]"),
        d1: deletedWith("json_array(p.deleting_at)"),
      });
      yield* settled(lake);
      yield* lake.expire;
      expect(yield* settled(lake)).toBe("idle");
      const fold = yield* Fold;
      yield* fold.apply({ _tag: "FenceDeletedProject", projectId: id });
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("gives the fold every event once, erased or not", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { rows } = mixedDay();
      const later = [event("late")];
      yield* lake.append(rows);
      yield* deletePerson();
      yield* settled(lake);
      yield* lake.append(later);
      const { log } = yield* drain({
        table: lake.lake,
        metadata: lake.metadata(),
      });
      expect(uuids(log).toSorted()).toEqual(uuidsOf([...rows, ...later]));
    }),
  );

  it.effect("does nothing without a deletion", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      yield* lake.append([event("somebody")]);
      expect(yield* step(lake)).toBe("idle");
      expect(lake.calls()).toBe(0);
    }),
  );

  it.effect("keeps events that arrive while a file is being swapped", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const arriving = [event("late"), event(SECRET, AFTER)];
      yield* lake.append(rows);
      yield* deletePerson();
      lake.beforeNextCommit(lake.append(arriving));
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...arriving]));
    }),
  );

  it.effect("starts a file again when Cloudflare merges it first", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = [event("another")];
      yield* lake.append(rows);
      yield* lake.append(more);
      yield* deletePerson();
      lake.beforeNextCommit(lake.merge);
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
      yield* lake.expire;
      yield* sweep(lake);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );

  it.effect(
    "starts a file again when a merge and a cleanup remove it while it is read",
    () =>
      Effect.gen(function* () {
        const lake = eventLake();
        const { kept, rows } = mixedDay();
        yield* lake.append(rows);
        yield* deletePerson();
        const [source] = yield* lake.live;
        const slices = Effect.map(rowsIn("event_erasure_files"), (files) =>
          files.filter(({ state }) => String(state).includes('"Slice"')),
        );
        while ((yield* slices).length === 0) {
          yield* step(lake);
        }
        lake.beforeNextRead(Effect.andThen(lake.merge, lake.expire));
        const failed = yield* Effect.flip(step(lake));
        expect(failed.message).toContain(String(source?.file_path));
        expect(yield* settled(lake)).toBe("waiting");
        expect(yield* lake.uuids).toEqual(uuidsOf(kept));
        yield* lake.expire;
        yield* sweep(lake);
        expect(yield* settled(lake)).toBe("idle");
        expect(yield* statusOf()).toEqual([true]);
      }),
  );

  it.effect(
    "looks again when a merge and a cleanup remove a file before it is read",
    () =>
      Effect.gen(function* () {
        const lake = eventLake();
        const { kept, rows } = mixedDay();
        yield* lake.append(rows);
        yield* deletePerson();
        lake.beforeNextRead(Effect.andThen(lake.merge, lake.expire));
        expect(yield* settled(lake)).toBe("waiting");
        expect(yield* statusOf()).toEqual([false]);
        expect(yield* lake.uuids).toEqual(uuidsOf(kept));
        yield* lake.expire;
        expect(yield* settled(lake)).toBe("idle");
        expect(yield* statusOf()).toEqual([true]);
      }),
  );

  it.effect("catches an event stored after the first pass", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      expect(yield* settled(lake)).toBe("waiting");
      yield* lake.append([event(SECRET)]);
      yield* lake.expire;
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
      expect(yield* statusOf()).toEqual([false]);
      yield* lake.expire;
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );

  it.effect(
    "stays pending while a file outside the table holds the events, for that project only",
    () =>
      Effect.gen(function* () {
        const lake = eventLake();
        yield* lake.append([event("somebody"), event(SECRET)]);
        const [file] = yield* lake.live;
        yield* deletePerson();
        yield* deletePerson(2, OTHER);
        expect(yield* settled(lake)).toBe("waiting");
        const copy = yield* lake.lake.read(file?.file_path ?? "", 0, 1e9);
        yield* lake.expire;
        const upload = yield* lake.lake.upload(
          "s3://lake/events/data/stranded.parquet",
        );
        yield* upload.part(new Uint8Array(copy));
        yield* upload.complete;
        for (let count = 0; count < 20; count += 1) {
          yield* step(lake);
          if ((yield* statusOf(2))[0] === true) {
            break;
          }
        }
        expect(yield* statusOf()).toEqual([false]);
        expect(yield* statusOf(2)).toEqual([true]);
      }),
  );

  it.effect.each(["before", "after"] as const)(
    "ends the same after stopping %s any call to the lake",
    (when) =>
      Effect.gen(function* () {
        const { kept, rows } = mixedDay();
        const run = (at: number) =>
          Effect.gen(function* () {
            for (const table of [
              "basin_erasure",
              "event_deletions",
              "event_erasure_run",
              "event_erasure_files",
            ]) {
              yield* portableSql(`delete from ${table}`);
            }
            const lake = eventLake();
            yield* lake.append(rows);
            yield* deletePerson();
            lake.cutAt(at, when);
            expect(yield* settled(lake)).toBe("waiting");
            const calls = lake.calls();
            expect(yield* lake.uuids).toEqual(uuidsOf(kept));
            yield* lake.expire;
            yield* sweep(lake);
            expect(yield* settled(lake)).toBe("idle");
            expect(yield* statusOf()).toEqual([true]);
            return calls;
          });
        const calls = yield* run(0);
        expect(calls).toBeGreaterThan(10);
        for (let at = 1; at <= calls; at += 1) {
          yield* run(at);
        }
      }),
    120_000,
  );
});
