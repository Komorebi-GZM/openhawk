import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Duration, Effect } from "effect";
import { icebergManifests } from "icebird";

import { r2EventTables } from "../../stacks/cloudflare/event-tables.ts";
import {
  cloudDefaults,
  identityOf,
  maintain,
} from "../testing/cloudflare-catalog.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
  visibleBuildRows,
} from "../testing/identity-build.ts";
import { buildKey, sentinelRow } from "./identity-build.ts";
import type { BuildWriter } from "./identity-build.ts";

type Catalog = ReturnType<typeof localIdentityCatalog>;

const DELETED = 1;
const KEPT = 2;
const WRITING = 3;

beforeEach(resetIdentityBuilds);

const withCatalog = <Value, Failure, Requirements>(
  body: (
    catalog: Catalog,
    writer: BuildWriter,
  ) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const catalog = localIdentityCatalog();
      catalog.install();
      return catalog;
    }),
    (catalog) =>
      Effect.flatMap(catalog.writer(), (writer) => body(catalog, writer)),
    (catalog) => Effect.sync(catalog.uninstall),
  );

const setting = Effect.gen(function* () {
  const account = cloudDefaults();
  yield* maintain(account);
  const { max_snapshot_age: age, min_snapshots_to_keep: keep } =
    yield* Effect.fromNullishOr(identityOf(account)?.snapshot_expiration);
  const hours = /^(?<hours>\d+)h$/u.exec(age ?? "")?.groups?.["hours"];
  return {
    olderThan: Duration.hours(Number(yield* Effect.fromNullishOr(hours))),
    keepLast: yield* Effect.fromNullishOr(keep),
  };
});

const filesOf = (catalog: Catalog, id: number | bigint) =>
  Effect.promise(async () => {
    const metadata = catalog.metadata();
    const snapshot = metadata?.snapshots?.find(
      (entry) => entry["snapshot-id"] === id,
    );
    if (metadata === undefined || snapshot === undefined) {
      return [];
    }
    const manifests = await icebergManifests({
      metadata: { ...metadata, "current-snapshot-id": snapshot["snapshot-id"] },
      resolver: catalog.resolver,
    });
    const data = manifests
      .flatMap(({ entries }) => entries)
      .filter((entry) => entry.status !== 2)
      .map((entry) => entry.data_file.file_path);
    return [
      snapshot["manifest-list"],
      ...manifests.map(({ url }) => url),
      ...data,
    ];
  });

const expireAfter = (catalog: Catalog, elapsed: Duration.Duration) =>
  Effect.gen(function* () {
    const { olderThan, keepLast } = yield* setting;
    const snapshots = catalog.metadata()?.snapshots ?? [];
    const oldest =
      Date.now() + Duration.toMillis(elapsed) - Duration.toMillis(olderThan);
    const kept = snapshots.filter(
      (snapshot, index) =>
        index >= snapshots.length - keepLast ||
        snapshot["timestamp-ms"] >= oldest,
    );
    const live = new Set(
      (yield* Effect.forEach(kept, (snapshot) =>
        filesOf(catalog, snapshot["snapshot-id"]),
      )).flat(),
    );
    const listed = yield* Effect.forEach(snapshots, (snapshot) =>
      filesOf(catalog, snapshot["snapshot-id"]),
    );
    for (const path of listed.flat()) {
      if (!live.has(path)) {
        catalog.files.delete(path);
      }
    }
    catalog.amend({ snapshots: kept });
  });

const append = (catalog: Catalog, writer: BuildWriter, project: number) =>
  Effect.gen(function* () {
    const before = new Set(catalog.files.keys());
    yield* writer.append([sentinelRow(project, "build", 0)]);
    return yield* Effect.fromNullishOr(
      [...catalog.files.keys()].find(
        (path) => path.endsWith(".parquet") && !before.has(path),
      ),
    );
  });

const collect = (writer: BuildWriter, project: number) =>
  writer.collect(new Set([buildKey(project, "build")]));

const projectsIn = () =>
  visibleBuildRows
    .map((row) => row.project_id)
    .toSorted((one, other) => one - other);

const readingWhile = (
  catalog: Catalog,
  meanwhile: Effect.Effect<unknown, unknown>,
) => {
  const list = catalog.metadata()?.snapshots?.at(-1)?.["manifest-list"] ?? "";
  let started = false;
  const reading = async (key: string) => {
    if (!started && list !== "" && list.endsWith(`/${key}`)) {
      started = true;
      await Effect.runPromise(meanwhile);
    }
  };
  return Effect.gen(function* () {
    const writer: BuildWriter = yield* r2EventTables({
      ...catalog.lake,
      bucket: {
        ...catalog.bucket,
        head: async (key) => {
          await reading(key);
          return catalog.bucket.head(key);
        },
        get: async (key, options) => {
          await reading(key);
          return catalog.bucket.get(key, options);
        },
      },
    }).identityBuilds;
    return writer;
  });
};

const nothingMissing = (catalog: Catalog) =>
  Effect.gen(function* () {
    const id = catalog.metadata()?.["current-snapshot-id"];
    const files = yield* filesOf(catalog, yield* Effect.fromNullishOr(id));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((path) => !catalog.files.has(path))).toEqual([]);
  });

const LATER = Duration.hours(7);

describe("old versions of the identity table", () => {
  it.effect(
    "take a deleted project's file with them after 6 hours, however few writes follow",
    () =>
      withCatalog((catalog, writer) =>
        Effect.gen(function* () {
          const deleted = yield* append(catalog, writer, DELETED);
          const kept = yield* append(catalog, writer, KEPT);
          yield* collect(writer, DELETED);
          yield* expireAfter(catalog, Duration.hours(5));
          expect(catalog.files.has(deleted)).toBe(true);
          yield* expireAfter(catalog, LATER);
          expect(catalog.files.has(deleted)).toBe(false);
          expect(catalog.files.has(kept)).toBe(true);
          expect(projectsIn()).toEqual([KEPT]);
          yield* nothingMissing(catalog);
        }),
      ),
  );

  it.effect(
    "fail a write that is reading one when it expires, and the next write loses nothing",
    () =>
      withCatalog((catalog, writer) =>
        Effect.gen(function* () {
          yield* append(catalog, writer, KEPT);
          const slow = yield* readingWhile(
            catalog,
            Effect.andThen(
              append(catalog, writer, DELETED),
              expireAfter(catalog, LATER),
            ),
          );
          expect(
            yield* Effect.flip(append(catalog, slow, WRITING)),
          ).toMatchObject({ _tag: "IdentityBuildFailed" });
          expect(projectsIn()).toEqual([DELETED, KEPT]);
          yield* append(catalog, slow, WRITING);
          expect(projectsIn()).toEqual([DELETED, KEPT, WRITING]);
          yield* nothingMissing(catalog);
        }),
      ),
  );

  it.effect(
    "fail a cleanup that is reading one when it expires, and the next cleanup completes",
    () =>
      withCatalog((catalog, writer) =>
        Effect.gen(function* () {
          const deleted = yield* append(catalog, writer, DELETED);
          yield* append(catalog, writer, KEPT);
          const slow = yield* readingWhile(
            catalog,
            Effect.andThen(
              append(catalog, writer, WRITING),
              expireAfter(catalog, LATER),
            ),
          );
          expect(yield* Effect.flip(collect(slow, DELETED))).toMatchObject({
            _tag: "IdentityBuildFailed",
          });
          expect(projectsIn()).toEqual([DELETED, KEPT, WRITING]);
          yield* collect(slow, DELETED);
          yield* expireAfter(catalog, LATER);
          expect(catalog.files.has(deleted)).toBe(false);
          expect(projectsIn()).toEqual([KEPT, WRITING]);
          yield* nothingMissing(catalog);
        }),
      ),
  );
});
