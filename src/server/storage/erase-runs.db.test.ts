import { setTimeout } from "node:timers/promises";

import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { Fold } from "../../fold/fold.ts";
import {
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../testing/databases.ts";
import {
  BEFORE,
  deletePerson,
  event,
  foldAll,
  rowsIn,
  SECRET,
  settled,
  statusOf,
  step,
  sweep,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";

type Lake = ReturnType<typeof eventLake>;

const ALL = { deleteEvents: true, deleteRecordings: false, keepPerson: false };

const removeId = (projectId: number, distinctId: string, flags = ALL) =>
  Effect.flatMap(Fold, (fold) =>
    fold.apply({
      _tag: "DeletePersons",
      projectId,
      target: { distinctIds: [distinctId] },
      flags,
    }),
  );

const outside = "s3://lake/events/data/outside.parquet";

const newest = (lake: Lake) =>
  Effect.gen(function* () {
    const file = (yield* lake.live).at(-1);
    return yield* lake.lake.read(file?.file_path ?? "", 0, 1e9);
  });

const storeOutside = (lake: Lake, copy: ArrayBuffer, uploaded: Date) =>
  Effect.gen(function* () {
    const upload = yield* lake.lake.upload(outside);
    yield* upload.part(new Uint8Array(copy));
    yield* upload.complete;
    lake.uploadedAt(outside, uploaded);
  });

const daysLater = (days: number) => new Date(Date.now() + days * 86_400_000);

const pause = Effect.promise(() => setTimeout(3));

const weekPasses = (lake: Lake) =>
  Effect.andThen(lake.expire, Effect.asVoid(settled(lake)));

onEachDatabase("one round of erasing", (it) => {
  it.effect("ends while somebody else is deleted every week", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_weekly");
      yield* seedPerson(1, { project: id, ids: ["first"] });
      yield* lake.append([event("first", BEFORE, id)]);
      yield* removeId(id, "first");
      yield* settled(lake);
      const first: (boolean | undefined)[] = [];
      for (let week = 1; week <= 3; week += 1) {
        yield* seedPerson(week + 1, { project: id, ids: [`next-${week}`] });
        yield* lake.append([
          event("somebody", BEFORE, id),
          event(`next-${week}`, BEFORE, id),
        ]);
        yield* removeId(id, `next-${week}`);
        yield* weekPasses(lake);
        first.push((yield* statusOf(id)).at(-1));
      }
      expect(first).toEqual([true, true, true]);
    }),
  );

  it.effect("ends while a new file arrives before every step", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const kept = [event("somebody")];
      yield* lake.append([...kept, event(SECRET)]);
      yield* deletePerson();
      let last = "more";
      for (let steps = 0; last !== "idle" && steps < 50; steps += 1) {
        const arrived = [event(`new-${steps}`)];
        kept.push(...arrived);
        yield* lake.append(arrived);
        yield* lake.expire;
        last = yield* step(lake);
      }
      expect(last).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("doesn't wait for the snapshots of a table that was replaced", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const kept = [event("somebody")];
      yield* lake.append([event("first"), event(SECRET)]);
      yield* lake.append([event("second")]);
      yield* deletePerson();
      expect(yield* settled(lake)).toBe("waiting");
      const former = lake.paths();
      lake.change(eventLake().metadata);
      yield* lake.append(kept);
      yield* sweep(lake);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([false]);
      for (const path of former) {
        lake.remove(path);
      }
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("still erases somebody who is deleted again meanwhile", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_again");
      const kept = [
        event("one", BEFORE, id),
        event("two", BEFORE, id),
        event("three", BEFORE, id),
      ];
      yield* seedPerson(1, { project: id, ids: ["again"] });
      for (const row of kept) {
        yield* lake.append([row, event("again", BEFORE, id)]);
      }
      yield* removeId(id, "again");
      yield* step(lake);
      yield* seedPerson(2, { project: id, ids: ["again"] });
      yield* removeId(id, "again");
      yield* settled(lake);
      yield* weekPasses(lake);
      expect(yield* statusOf(id)).toEqual([false, true]);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
      yield* weekPasses(lake);
      yield* weekPasses(lake);
      expect(yield* statusOf(id)).toEqual([true, true]);
    }),
  );

  it.effect("waits for a file outside the table, however late it came", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_outside");
      yield* seedPerson(1, { project: id, ids: ["gone"] });
      yield* lake.append([event("gone", BEFORE, id)]);
      const copy = yield* newest(lake);
      yield* removeId(id, "gone");
      yield* settled(lake);
      yield* lake.expire;
      yield* storeOutside(lake, copy, daysLater(6));
      yield* settled(lake);
      expect(yield* statusOf(id)).toEqual([false]);
      lake.remove(outside);
      yield* weekPasses(lake);
      expect(yield* statusOf(id)).toEqual([true]);
    }),
  );

  it.effect("isn't held up by a file of somebody deleted since", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_since");
      yield* seedPerson(1, { project: id, ids: ["gone"] });
      yield* seedPerson(2, { project: id, ids: ["since"] });
      yield* lake.append([event("gone", BEFORE, id)]);
      yield* removeId(id, "gone");
      yield* settled(lake);
      yield* lake.append([event("since", BEFORE, id)]);
      const copy = yield* newest(lake);
      yield* removeId(id, "since");
      yield* lake.expire;
      yield* storeOutside(lake, copy, new Date());
      yield* settled(lake);
      expect(yield* statusOf(id)).toEqual([false, true]);
    }),
  );

  it.effect("keeps to a deletion whose person was deleted again since", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_again");
      const first = event("gone", new Date().toISOString(), id);
      yield* lake.append([first]);
      yield* foldAll(lake);
      yield* pause;
      yield* removeId(id, "gone", { ...ALL, keepPerson: true });
      yield* pause;
      yield* (yield* EventErasure).run({ everyMs: 0, settleMs: 0 });
      yield* pause;
      yield* removeId(id, "gone", { ...ALL, deleteEvents: false });
      yield* pause;
      yield* lake.append([event("gone", new Date().toISOString(), id)]);
      yield* foldAll(lake);
      yield* pause;
      yield* removeId(id, "gone", { ...ALL, keepPerson: true });
      yield* settled(lake);
      yield* lake.expire;
      yield* settled(lake);
      expect(yield* statusOf(id)).toEqual([false, true]);
      expect(yield* lake.uuids).not.toContain(first.uuid);
    }),
  );

  it.effect("dates a deletion like the events that it hides", () =>
    Effect.gen(function* () {
      const { id } = yield* addProject("phc_dated");
      yield* seedPerson(1, { project: id, ids: ["one"] });
      yield* removeId(id, "one");
      const early = yield* portableSql(`select 1 from event_deletions d
        join basin_erasure e on e.project_id = d.project_id
        where d.created_at <> e.cutoff_received_at`);
      expect(early).toEqual([]);
    }),
  );

  it.effect("keeps events sent before a delete that kept them", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { id } = yield* addProject("phc_kept");
      yield* seedPerson(1, { project: id, ids: ["again"] });
      yield* removeId(id, "again");
      const received = new Date(Date.now() + 1).toISOString();
      const later = event("again", received, id);
      yield* lake.append([event("again", BEFORE, id), later]);
      yield* Effect.promise(() => setTimeout(5));
      yield* seedPerson(2, { project: id, ids: ["again"] });
      yield* removeId(id, "again", { ...ALL, deleteEvents: false });
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual([later.uuid]);
    }),
  );

  it.effect("finds the next files to read by an index", () =>
    Effect.gen(function* () {
      yield* dialectSql({
        postgres: `insert into event_erasure_files (path, state)
          select i::text, '{"_tag":"Read"}' from generate_series(1, 5000) as i`,
        d1: `insert into event_erasure_files (path, state)
          with recursive files(i) as (select 1
            union all select i + 1 from files where i < 5000)
          select i, '{"_tag":"Read"}' from files`,
      });
      yield* portableSql("analyze event_erasure_files");
      const plan = yield* dialectSql({
        postgres: `explain select path, state from event_erasure_files
          where state::jsonb ->> '_tag' = 'Unread' order by path limit 100`,
        d1: `explain query plan select path, state from event_erasure_files
          where json_extract(state, '$._tag') = 'Unread'
          order by path limit 100`,
      });
      expect(JSON.stringify(plan)).toContain("event_erasure_files_tag_idx");
      expect(JSON.stringify(plan)).not.toMatch(/sort|b-tree/iu);
    }),
  );

  it.effect("records a manifest before it's written", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      yield* lake.append([
        { ...event(SECRET), ingestedAt: "2026-12-20T10:00:00.000Z" },
        { ...event("beside"), ingestedAt: "2026-12-20T10:00:00.000Z" },
        { ...event("other"), ingestedAt: "2026-12-21T10:00:00.000Z" },
      ]);
      yield* deletePerson();
      const { resolver } = lake.lake;
      const stopped: Lake = {
        ...lake,
        lake: {
          ...lake.lake,
          resolver: {
            ...resolver,
            writer: (path) => {
              if (
                path.endsWith("-added.avro") ||
                resolver.writer === undefined
              ) {
                throw new LakeTableError({ message: "stopped" });
              }
              return resolver.writer(path);
            },
          },
        },
      };
      const failed = yield* step(stopped).pipe(Effect.forever, Effect.flip);
      expect(failed.message).toContain("stopped");
      const written = lake
        .paths()
        .filter((path) => path.endsWith("-kept.avro"));
      expect(written.length).toBe(1);
      const files = yield* rowsIn("event_erasure_files");
      expect(files.map(({ path }) => path)).toContain(
        `s3://lake/${written[0]}`,
      );
    }),
  );
});
