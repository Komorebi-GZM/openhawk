import { expect } from "@effect/vitest";
import { Duration, Effect } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import {
  encodeState,
  EventErasure,
  FileStates,
} from "../../event-erasure/event-erasure.ts";
import type { TestDatabase } from "../testing/databases.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import {
  deletePerson,
  event,
  LIMITS,
  mixedDay,
  rowsIn,
  SECRET,
  settled,
  slices,
  statusOf,
  step,
  sweep,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { listedIn } from "./erasure-leftovers.ts";

type Lake = ReturnType<typeof eventLake>;

const UNCLEAR: Readonly<
  Record<string, (metadata: TableMetadata) => TableMetadata>
> = {
  "no snapshots": (metadata) => ({ ...metadata, snapshots: [] }),
  "only the newest snapshot": (metadata) => ({
    ...metadata,
    snapshots: (metadata.snapshots ?? []).slice(-1),
  }),
  "only the newest snapshot and no log": (metadata) => ({
    ...metadata,
    snapshots: (metadata.snapshots ?? []).slice(-1),
    "snapshot-log": [],
  }),
  "the newest snapshot missing": (metadata) => ({
    ...metadata,
    snapshots: (metadata.snapshots ?? []).slice(0, -1),
    "snapshot-log": [],
  }),
  "a newer sequence than its snapshots": (metadata) => ({
    ...metadata,
    "last-sequence-number": metadata["last-sequence-number"] + 1,
  }),
  "an older snapshot as current": (metadata) => {
    const id = metadata.snapshots?.[0]?.["snapshot-id"] ?? 0;
    return {
      ...metadata,
      "current-snapshot-id": id,
      refs: { main: { "snapshot-id": id, type: "branch" } },
    };
  },
  "no main branch": (metadata) => ({ ...metadata, refs: {} }),
  "a main branch elsewhere": (metadata) => ({
    ...metadata,
    refs: { main: { "snapshot-id": 1, type: "branch" } },
  }),
  "another branch": (metadata) => ({
    ...metadata,
    refs: { ...metadata.refs, other: { "snapshot-id": 1, type: "branch" } },
  }),
  "a gap in the snapshots": (metadata) => ({
    ...metadata,
    snapshots: (metadata.snapshots ?? []).filter(
      (_snapshot, index) => index !== 1,
    ),
    "snapshot-log": (metadata["snapshot-log"] ?? []).filter(
      (_entry, index) => index !== 1,
    ),
  }),
};

const unmarked = (
  snapshot: NonNullable<TableMetadata["snapshots"]>[number],
) => ({ ...snapshot, summary: { operation: snapshot.summary.operation } });

const READ = { size: 1, uploaded: 1, projects: [], rewritten: false };

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

const stored = (lake: Lake) => lake.paths().map((key) => `s3://lake/${key}`);

const withLeftover = Effect.gen(function* () {
  const lake = eventLake();
  yield* lake.append(mixedDay().rows);
  yield* lake.append([event("another")]);
  yield* deletePerson();
  lake.beforeNextCommit(lake.merge);
  yield* settled(lake);
  const files = yield* rowsIn("event_erasure_files");
  const left = files
    .filter(({ state }) => String(state).includes("Abandoned"))
    .map(({ path }) => String(path));
  return { lake, left };
});

const failingOnce = (lake: Lake): Lake => {
  let fails = true;
  const commit: Lake["lake"]["commit"] = (staged) =>
    Effect.suspend(() => {
      const failed = fails;
      fails = false;
      return failed
        ? Effect.fail(new LakeTableError({ message: "503" }))
        : lake.lake.commit(staged);
    });
  return { ...lake, lake: { ...lake.lake, commit } };
};

const on = (day: string, id: string) => ({
  ...event(id),
  ingestedAt: `2026-12-${day}T10:00:00.000Z`,
});

const besideOthers = [SECRET, "zz"].flatMap((id) => [
  on("20", id),
  on("21", id),
]);

const ownManifests = (lake: Lake, id: string = SECRET.slice(0, 16)) =>
  lake.holding(id).filter((path) => /-(?:added|kept)\.avro$/u.test(path));

onEachDatabase("cleaning up after erasing", (it) => {
  it.effect(
    "waits for a manifest that a failed commit left, and removes it",
    () =>
      Effect.gen(function* () {
        const lake = failingOnce(eventLake());
        yield* lake.append(besideOthers);
        yield* deletePerson();
        yield* settled(lake);
        expect(ownManifests(lake).length).toBeGreaterThan(0);
        yield* lake.expire;
        yield* settled(lake);
        expect(yield* statusOf()).toEqual([false]);
        yield* sweep(lake);
        yield* settled(lake);
        yield* sweep(lake);
        expect(ownManifests(lake)).toEqual([]);
        expect(yield* settled(lake)).toBe("idle");
        expect(yield* statusOf()).toEqual([true]);
        expect((yield* lake.uuids).length).toBe(2);
      }),
  );

  it.effect("removes its own manifests once no snapshot lists them", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      yield* lake.append(besideOthers);
      yield* deletePerson();
      yield* settled(lake);
      yield* sweep(lake);
      const listed = ownManifests(lake, "zz");
      expect(listed.length).toBeGreaterThan(0);
      yield* lake.merge;
      yield* lake.expire;
      expect(ownManifests(lake, "zz")).toEqual(listed);
      yield* sweep(lake);
      expect(ownManifests(lake, "zz")).toEqual([]);
    }),
  );

  it.effect("removes what a lost race left behind, and nothing else", () =>
    Effect.gen(function* () {
      const { lake, left } = yield* withLeftover;
      const before = stored(lake);
      const events = yield* lake.uuids;
      const listed = yield* listedIn(lake.metadata(), lake.lake);
      const present = left.filter(
        (path) => before.includes(path) && !listed.has(path),
      );
      expect(present.some((path) => path.endsWith(".parquet"))).toBe(true);
      expect(present.some((path) => path.endsWith(".avro"))).toBe(true);
      yield* sweep(lake);
      const gone = before.filter((path) => !stored(lake).includes(path));
      expect(gone.toSorted()).toEqual(present.toSorted());
      expect(yield* lake.uuids).toEqual(events);
      const files = yield* rowsIn("event_erasure_files");
      expect(
        files.filter(
          ({ path, state }) =>
            String(state).includes("Abandoned") && !listed.has(String(path)),
        ),
      ).toEqual([]);
    }),
  );

  it.effect("waits until a file has been left and stored for 3 days", () =>
    Effect.gen(function* () {
      const { lake, left } = yield* withLeftover;
      const before = stored(lake);
      yield* sweep(lake, Duration.days(3));
      expect(stored(lake)).toEqual(before);
      for (const path of left) {
        lake.uploadedAt(path, new Date(Date.now() + 60_000));
      }
      yield* sweep(lake);
      expect(stored(lake)).toEqual(before);
      for (const path of left) {
        lake.uploadedAt(path, daysAgo(4));
      }
      yield* sweep(lake, Duration.days(3));
      expect(stored(lake)).toEqual(before);
    }),
  );

  it.effect("keeps a file that any kept snapshot lists", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      yield* settled(lake);
      const swapped = yield* lake.live;
      const paths = stored(lake);
      yield* lake.append([event("another")]);
      yield* lake.merge;
      expect(
        (yield* lake.live).some((file) =>
          swapped.some(({ file_path: path }) => path === file.file_path),
        ),
      ).toBe(false);
      yield* (yield* EventErasure).abandon(paths);
      yield* sweep(lake);
      expect(paths.filter((path) => !stored(lake).includes(path))).toEqual([]);
    }),
  );

  it.effect("keeps a file that only the second look at the catalog lists", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      const old = lake.metadata();
      yield* deletePerson();
      yield* settled(lake);
      yield* (yield* EventErasure).abandon(
        (yield* lake.live).map((file) => file.file_path),
      );
      lake.answerNextLoadWith(old);
      yield* sweep(lake);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("removes nothing when a snapshot goes while it is read", () =>
    Effect.gen(function* () {
      const { lake } = yield* withLeftover;
      const [oldest] = lake.metadata().snapshots ?? [];
      lake.remove(oldest?.["manifest-list"] ?? "");
      const before = stored(lake);
      const failed = yield* Effect.flip(sweep(lake));
      expect(failed.message).toContain("couldn't read the manifests");
      expect(stored(lake)).toEqual(before);
    }),
  );

  it.effect("removes nothing when the second look is older", () =>
    Effect.gen(function* () {
      const { lake } = yield* withLeftover;
      const before = stored(lake);
      const old = lake.metadata();
      yield* lake.append([event("late")]);
      const now = stored(lake);
      yield* sweep({
        ...lake,
        lake: {
          ...lake.lake,
          load: Effect.tap(lake.lake.load, () =>
            Effect.sync(() => {
              lake.answerNextLoadWith(old);
            }),
          ),
        },
      });
      expect(before.length).toBeLessThan(now.length);
      expect(stored(lake)).toEqual(now);
    }),
  );

  it.effect.each(Object.entries(UNCLEAR))(
    "removes nothing when the catalog answers with %s",
    ([, change]) =>
      Effect.gen(function* () {
        const { lake } = yield* withLeftover;
        yield* (yield* EventErasure).abandon(
          (yield* lake.live).map((file) => file.file_path),
        );
        const before = stored(lake);
        lake.change(change);
        yield* sweep(lake);
        expect(stored(lake)).toEqual(before);
      }),
  );

  it.effect("removes nothing when the second look is at another table", () =>
    Effect.gen(function* () {
      const { lake } = yield* withLeftover;
      const before = stored(lake);
      const other = {
        ...lake.metadata(),
        "table-uuid": "0193f6d2-7c1e-7000-8000-0000000000ff",
      };
      lake.answerNextLoadWith(other);
      yield* sweep(lake);
      expect(stored(lake)).toEqual(before);
    }),
  );

  it.effect("reads our commits even when their mark is gone", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      yield* lake.append(mixedDay().rows);
      yield* deletePerson();
      yield* settled(lake);
      const paths = (yield* lake.live).map((file) => file.file_path);
      yield* lake.append([event("another")]);
      yield* lake.merge;
      lake.change((metadata) => ({
        ...metadata,
        snapshots: (metadata.snapshots ?? []).map((snapshot) =>
          unmarked(snapshot),
        ),
      }));
      yield* (yield* EventErasure).abandon(paths);
      yield* sweep(lake);
      expect(paths.filter((path) => !stored(lake).includes(path))).toEqual([]);
    }),
  );

  it.effect("keeps a file that is in use again by the time of the delete", () =>
    Effect.gen(function* () {
      const { lake } = yield* withLeftover;
      const before = stored(lake);
      const context = yield* Effect.context<TestDatabase>();
      const back = portableSql(
        `update event_erasure_files set state = '${encodeState(FileStates.Read(READ))}'`,
      ).pipe(Effect.orDie, Effect.provideContext(context));
      yield* sweep({
        ...lake,
        lake: {
          ...lake.lake,
          fileAt: (path) => Effect.andThen(back, lake.lake.fileAt(path)),
        },
      });
      expect(stored(lake)).toEqual(before);
    }),
  );

  it.effect("leaves the slices a run can still use", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      for (let written = 0; written < rows.length / LIMITS.slice.rows;) {
        yield* step(lake);
        written = (yield* slices).length;
      }
      const before = stored(lake);
      for (const path of before) {
        lake.uploadedAt(path, daysAgo(30));
      }
      yield* sweep(lake);
      expect(stored(lake)).toEqual(before);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("remembers what was left after the run has finished", () =>
    Effect.gen(function* () {
      const erasure = yield* EventErasure;
      yield* deletePerson();
      const run = yield* Effect.fromOption(
        yield* erasure.run({ everyMs: 0, settleMs: 0 }),
      );
      yield* erasure.markRead(
        run,
        [{ path: "read", state: FileStates.Read(READ) }],
        [],
      );
      yield* erasure.abandon(["left"]);
      yield* erasure.finish(run, []);
      const files = yield* rowsIn("event_erasure_files");
      expect(files.map(({ path }) => path)).toEqual(["left"]);
    }),
  );

  it.effect("says the events are gone only once its own file is", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      yield* lake.append(mixedDay().rows);
      yield* deletePerson();
      yield* settled(lake);
      yield* lake.expire;
      const path = "s3://lake/events/data/left.parquet";
      const upload = yield* lake.lake.upload(path);
      yield* upload.part(new Uint8Array(8));
      yield* upload.complete;
      yield* (yield* EventErasure).abandon([path]);
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* statusOf()).toEqual([false]);
      yield* sweep(lake);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );
});
