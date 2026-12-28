import { Effect } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import type { eraseModel } from "./erase-model.ts";
import type { eventLake, SentEvent } from "./event-lake.ts";
import type { LateCommit } from "./late-commits.ts";
import { lateMerge, lateUpload } from "./late-commits.ts";

const BUCKET = "s3://lake/";
const DAY = 86_400_000;

export const foreignFiles = (
  lake: ReturnType<typeof eventLake>,
  model: ReturnType<typeof eraseModel>,
  own: Set<string>,
  random: () => number,
) => {
  const foreign = new Set<string>();
  const everLive = new Set<string>();
  const copies: Uint8Array[] = [];
  const uploads: LateCommit[] = [];
  const merges: LateCommit[] = [];
  const slow: Effect.Effect<void>[] = [];
  let latest = 0;
  const pick = <Item>(items: readonly Item[]) =>
    items[Math.floor(random() * items.length)];
  const liveKeys = Effect.map(
    lake.live,
    (files) => new Set(files.map((file) => file.file_path.replace(BUCKET, ""))),
  );

  const uncommitted = () =>
    new Set([...uploads, ...merges].flatMap(({ paths }) => paths));

  const remember = Effect.gen(function* () {
    for (const key of yield* liveKeys) {
      const file = lake.files.get(key);
      if (!everLive.has(key) && file !== undefined) {
        everLive.add(key);
        copies.push(file.bytes);
      }
    }
  });

  const removeForeign = Effect.sync(() => {
    const kept = uncommitted();
    for (const key of foreign) {
      if (!kept.has(key)) {
        lake.remove(key);
        foreign.delete(key);
      }
    }
  });

  const storeForeign = (key: string, bytes: Uint8Array) => {
    latest = Math.max(latest + 1, Date.now());
    lake.store(key, bytes, new Date(latest));
    own.delete(key);
    foreign.add(key);
  };

  const storeCopy = (name: string) =>
    Effect.sync(() => {
      const copy = pick(copies);
      if (copy !== undefined) {
        storeForeign(
          `events/data/${name}-${crypto.randomUUID()}.parquet`,
          copy,
        );
      }
    });

  const replace = Effect.gen(function* () {
    const recorded = new Set(
      (yield* (yield* EventErasure).files).map(({ path }) =>
        path.replace(BUCKET, ""),
      ),
    );
    const late = uncommitted();
    const gone = [...everLive].filter((key) => !lake.files.has(key));
    const paths = [...new Set([...foreign, ...gone])].filter(
      (key) => !recorded.has(key) && !late.has(key),
    );
    const key = pick(paths);
    const copy = pick(copies);
    if (key !== undefined && copy !== undefined) {
      storeForeign(key, copy);
    }
  });

  const startUpload = (events: readonly SentEvent[]) =>
    Effect.gen(function* () {
      const { paths, commit } = yield* lateUpload(lake, events);
      uploads.push({
        paths,
        commit: Effect.tap(commit, () =>
          Effect.sync(() => {
            model.sent(events);
            for (const path of paths) {
              everLive.add(path);
            }
          }),
        ),
      });
    });
  const commitUpload = Effect.suspend(
    () => uploads.shift()?.commit ?? Effect.void,
  );
  const startLateMerge = Effect.gen(function* () {
    const merge = yield* lateMerge(lake);
    merges.push({
      ...merge,
      commit: Effect.tap(merge.commit, () =>
        Effect.sync(() => {
          for (const path of merge.paths) {
            foreign.delete(path);
          }
        }),
      ),
    });
    for (const path of merge.paths) {
      foreign.add(path);
    }
  });
  const commitMerge = Effect.suspend(
    () => merges.shift()?.commit ?? Effect.void,
  ).pipe(Effect.catchTag("CommitConflict", () => Effect.void));

  const startedMerge = Effect.gen(function* () {
    const before = new Set(lake.paths());
    yield* Effect.asVoid(lake.startMerge);
    return lake
      .paths()
      .filter((path) => !before.has(path) && path.endsWith(".parquet"));
  });

  const failedMerge = (daysLater: number) =>
    Effect.gen(function* () {
      const uploaded = new Date(Date.now() + daysLater * DAY);
      for (const path of yield* startedMerge) {
        foreign.add(path);
        lake.uploadedAt(path, uploaded);
      }
    });

  const slowMerge = Effect.gen(function* () {
    const paths = yield* startedMerge;
    const kept = paths.map((path) => ({
      path,
      bytes: lake.files.get(path)?.bytes,
    }));
    for (const path of paths) {
      lake.remove(path);
    }
    const arrives = Effect.sync(() => {
      for (const { path, bytes = new Uint8Array() } of kept) {
        storeForeign(path, bytes);
      }
    });
    slow.push(arrives);
    return arrives;
  });

  return {
    remember,
    newestCopy: () => copies.at(-1) ?? new Uint8Array(),
    store: storeForeign,
    remove: removeForeign,
    storeCopy,
    replace,
    startUpload,
    commitUpload,
    startLateMerge,
    commitMerge,
    failedMerge,
    slowMerge,
    slowMergeFails: Effect.suspend(() => slow.shift() ?? Effect.void),
    settle: Effect.gen(function* () {
      while (uploads.length > 0) {
        yield* commitUpload;
      }
      while (merges.length > 0) {
        yield* commitMerge;
      }
      slow.length = 0;
      yield* removeForeign;
    }),
  };
};
