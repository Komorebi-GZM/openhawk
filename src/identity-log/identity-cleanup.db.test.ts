import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { sentinelRow } from "../server/storage/identity-build.ts";
import { collectIdentityBuilds } from "../server/storage/identity-publisher.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import {
  resetIdentityBuilds,
  visibleBuildRows,
} from "../server/testing/identity-build.ts";
import { withCatalog } from "../server/testing/identity-publisher-db.ts";
import { addProject } from "../server/testing/projects.ts";

const LONG_AGO = "2020-01-01T00:00:00.000Z";

const RETIRED = { 1: "a", 2: "b" } as const;
const LIVE = { 1: "b", 2: "a" } as const;
const PROJECTS = [1, 2] as const;

const inTable = () =>
  visibleBuildRows.map((row) => `${row.project_id}/${row.build_id}`).toSorted();

const states = portableSql(
  "select project_id, build_id, state from basin_identity_builds order by project_id, build_id",
).pipe(
  Effect.map((rows) => rows.map((row) => Object.values(row ?? {}).join(" "))),
);

onEachDatabase("identity cleanup", (it) => {
  it.effect.each(["1/a", "1/b", "2/a", "2/b"])(
    "deletes nothing while build %s can't be read, then only retired builds",
    (unreadable) =>
      withCatalog((catalog, writer) =>
        Effect.gen(function* () {
          resetIdentityBuilds();
          const fileOf = new Map<string, string>();
          for (const id of PROJECTS) {
            yield* addProject(`phc_${id}`);
            for (const statement of [
              `insert into basin_identity_builds (project_id, build_id, state, retired_at)
                values (${id}, '${RETIRED[id]}', 'retired', '${LONG_AGO}'), (${id}, '${LIVE[id]}', 'active', null)`,
              `insert into basin_identity_state (project_id) values (${id}) on conflict do nothing`,
              `update basin_identity_state set build_id = '${LIVE[id]}' where project_id = ${id}`,
            ]) {
              yield* portableSql(statement);
            }
            for (const build of [RETIRED[id], LIVE[id]]) {
              const before = new Set(catalog.files.keys());
              yield* writer.append([sentinelRow(id, build, 0)]);
              const file = [...catalog.files.keys()].find(
                (path) => path.endsWith(".parquet") && !before.has(path),
              );
              fileOf.set(`${id}/${build}`, yield* Effect.fromNullishOr(file));
            }
          }
          const everything = ["1/a", "1/b", "2/a", "2/b"];
          expect(inTable()).toEqual(everything);

          const path = fileOf.get(unreadable) ?? "";
          const bytes = yield* Effect.fromNullishOr(catalog.files.get(path));
          catalog.files.delete(path);
          expect(
            yield* Effect.flip(collectIdentityBuilds(writer)),
          ).toMatchObject({ _tag: "IdentityBuildFailed" });
          expect(inTable()).toEqual(everything);
          expect(yield* states).toEqual([
            "1 a retired",
            "1 b active",
            "2 a active",
            "2 b retired",
          ]);

          catalog.files.set(path, bytes);
          const { keys } = yield* collectIdentityBuilds(writer);
          expect(keys.toSorted()).toEqual(["1/a", "2/b"]);
          expect(inTable()).toEqual(["1/b", "2/a"]);
          expect(yield* states).toEqual([
            "1 a collected",
            "1 b active",
            "2 a active",
            "2 b collected",
          ]);
        }),
      ),
  );
});
