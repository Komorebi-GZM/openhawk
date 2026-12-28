import { expect } from "@effect/vitest";
import { Array, Effect, Option } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import {
  LIMITS,
  OTHER,
  SECRET,
  deletePerson,
  event,
  rowsIn,
  settled,
  statusOf,
  step,
  sweep,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { lateUpload } from "../testing/late-commits.ts";
import type { EventLake } from "./event-files.ts";

const PATH = "s3://lake/events/data/left.parquet";
const WEEK = { everyMs: 604_800_000, settleMs: 0 };

const keyIn = (path: string) => path.replace("s3://lake/", "");

const erasedTwice = Effect.gen(function* () {
  const lake = eventLake();
  const copies: Uint8Array[] = [];
  for (const projectId of [1, 2]) {
    yield* lake.append([event(SECRET, undefined, projectId)]);
    const file = (yield* lake.live).at(-1);
    copies.push(
      new Uint8Array(yield* lake.lake.read(file?.file_path ?? "", 0, 1e9)),
    );
  }
  yield* lake.append([event("somebody")]);
  yield* deletePerson(1);
  yield* deletePerson(2, OTHER);
  yield* settled(lake);
  yield* lake.expire;
  expect(yield* settled(lake)).toBe("idle");
  const [first = new Uint8Array(), second = new Uint8Array()] = copies;
  const store = (bytes: Uint8Array, path = PATH) =>
    Effect.sync(() => {
      lake.store(keyIn(path), bytes);
    });
  const [file] = yield* lake.live;
  const other = new Uint8Array(
    yield* lake.lake.read(file?.file_path ?? "", 0, 1e9),
  );
  const storeMore = (count: number) =>
    Effect.forEach(Array.range(1, count), (number) =>
      store(other, `s3://lake/events/data/more-${number}.parquet`),
    );
  return { lake, store, storeMore, first, second };
});

const isRead = (path: string) =>
  Effect.map(rowsIn("event_erasure_files"), (files) =>
    files.some(
      (file) =>
        file["path"] === path && String(file["state"]).includes('"Read"'),
    ),
  );

const listings = (lake: ReturnType<typeof eventLake>) =>
  Effect.gen(function* () {
    let count = 0;
    const list: EventLake["list"] = (folder) =>
      Effect.suspend(() => {
        count += 1;
        return lake.lake.list(folder);
      });
    expect(yield* settled({ lake: { ...lake.lake, list } })).toBe("idle");
    return count;
  });

const startedDaysAgo = (days: number) =>
  portableSql(`update event_erasure_run set started_at =
    '${new Date(Date.now() - days * 86_400_000).toISOString()}'`);

const statuses = Effect.all([statusOf(1), statusOf(2)]);

onEachDatabase("a file left outside the table", (it) => {
  it.effect("reopens a completed deletion until the file is gone", () =>
    Effect.gen(function* () {
      const { lake, store, first } = yield* erasedTwice;
      expect(yield* statuses).toEqual([[true], [true]]);
      yield* store(first);
      for (let week = 0; week < 3; week += 1) {
        expect(yield* settled(lake)).toBe("idle");
        expect(yield* statuses).toEqual([[false], [true]]);
        yield* lake.expire;
      }
      expect(lake.paths()).toContain(PATH.replace("s3://lake/", ""));
      lake.remove(PATH);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statuses).toEqual([[true], [true]]);
    }),
  );

  it.effect(
    "reopens the deletion as soon as it's read, whatever the next file is",
    () =>
      Effect.gen(function* () {
        const { lake, store, first } = yield* erasedTwice;
        yield* lake.append([event("another")]);
        yield* store(first);
        yield* store(
          new Uint8Array(100),
          "s3://lake/events/data/unreadable.parquet",
        );
        const failed = yield* step(lake).pipe(Effect.forever, Effect.flip);
        expect(failed.message).toContain("unreadable");
        expect(yield* statuses).toEqual([[false], [true]]);
      }),
  );

  it.effect("is read again completely when it's replaced", () =>
    Effect.gen(function* () {
      const { lake, store, storeMore, first, second } = yield* erasedTwice;
      yield* store(first);
      yield* storeMore(LIMITS.scannedFiles);
      while (!(yield* isRead(PATH))) {
        expect(yield* step(lake)).toBe("more");
      }
      yield* store(second);
      lake.uploadedAt(PATH, new Date(Date.now() + 1000));
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statuses).toEqual([[true], [false]]);
    }),
  );

  it.effect("is read again when it replaced a file of the table", () =>
    Effect.gen(function* () {
      const { lake, store, storeMore, first } = yield* erasedTwice;
      yield* storeMore(LIMITS.scannedFiles);
      const [file] = yield* lake.live;
      const former = file?.file_path ?? "";
      while (!(yield* isRead(former))) {
        expect(yield* step(lake)).toBe("more");
      }
      yield* lake.append([event("another")]);
      yield* lake.merge;
      yield* lake.expire;
      expect(lake.paths()).not.toContain(keyIn(former));
      yield* store(first, former);
      lake.uploadedAt(former, new Date(Date.now() + 1000));
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statuses).toEqual([[false], [true]]);
    }),
  );

  it.effect("keeps its deletion pending when it's added to the table", () =>
    Effect.gen(function* () {
      const { lake } = yield* erasedTwice;
      const kept = yield* lake.uuids;
      const upload = yield* lateUpload(lake, [event(SECRET)]);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statuses).toEqual([[false], [true]]);
      yield* upload.commit;
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* statuses).toEqual([[false], [true]]);
      expect(yield* lake.uuids).toEqual(kept);
      yield* lake.expire;
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statuses).toEqual([[true], [true]]);
    }),
  );

  it.effect("is never removed, even when it's named like ours", () =>
    Effect.gen(function* () {
      const { lake, store, first } = yield* erasedTwice;
      const named = [
        "s3://lake/events/data/erasure-backup.parquet",
        "s3://lake/events/metadata/backup-added.avro",
      ];
      for (const path of named) {
        yield* store(first, path);
        lake.uploadedAt(path, new Date(0));
      }
      for (let week = 0; week < 3; week += 1) {
        expect(yield* settled(lake)).toBe("idle");
        yield* sweep(lake);
        yield* lake.expire;
      }
      expect(yield* statuses).toEqual([[false], [true]]);
      expect(lake.paths()).toEqual(
        expect.arrayContaining(named.map((path) => keyIn(path))),
      );
    }),
  );

  it.effect("costs no extra listing, however many there are", () =>
    Effect.gen(function* () {
      const { lake, store, storeMore, first } = yield* erasedTwice;
      yield* store(first);
      yield* storeMore(LIMITS.scannedFiles);
      const few = yield* listings(lake);
      yield* storeMore(5 * LIMITS.scannedFiles);
      expect(yield* listings(lake)).toBe(few);
    }),
  );

  it.effect("is looked for once a week", () =>
    Effect.gen(function* () {
      const { lake } = yield* erasedTwice;
      const erasure = yield* EventErasure;
      const starts = Effect.map(erasure.run(WEEK), Option.isSome);
      yield* startedDaysAgo(6);
      expect(yield* starts).toBe(false);
      yield* startedDaysAgo(8);
      expect(yield* starts).toBe(true);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* starts).toBe(false);
    }),
  );
});
