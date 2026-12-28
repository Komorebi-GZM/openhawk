import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect";

import { Sql } from "../db/pg.ts";
import { runScheduled } from "../server/scheduled.ts";
import { purgeDeletedProjects } from "../server/storage/project-purge.ts";
import {
  bucketReplayStore,
  ReplayStore,
} from "../server/storage/replay-store.ts";
import { enforceRetention } from "../server/storage/retention.ts";
import {
  bucketSymbolStore,
  SymbolStore,
} from "../server/storage/symbol-store.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { memoryBucket } from "../server/testing/memory-bucket.ts";
import { updatedByNewerVersion } from "../server/testing/newer-version.ts";
import { addProject } from "../server/testing/projects.ts";
import { testDatabaseLayer } from "../server/testing/test-database.ts";
import { PurgePg } from "./layer-pg.ts";
import { Purge } from "./purge.ts";

const OLD = "2026-01-01T00:00:00.000Z";

const start = Effect.gen(function* () {
  const bucket = memoryBucket();
  yield* addProject("phc_a");
  yield* addProject("phc_b");
  for (const statement of [
    `update projects set deleting_at = '${OLD}' where id = 1`,
    "insert into dashboards (project_id, name) values (1, 'd')",
    `insert into groups (project_id, group_type_index, group_key, created_at) values (1, 0, 'acme', '${OLD}')`,
    `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at) values (2, 'old', 'ann', '${OLD}', '${OLD}', '${OLD}')`,
  ]) {
    yield* portableSql(statement);
  }
  bucket.objects.set("p/1/s/live/block", "block");
  const left = Effect.all({
    dashboards: portableSql("select name from dashboards where project_id = 1"),
    groups: portableSql("select group_key from groups"),
    objects: Effect.sync(() => [...bucket.objects.keys()]),
    projects: Effect.flatMap(Purge, (purge) => purge.projects),
  });
  const run = runScheduled(
    enforceRetention(new Date()),
    purgeDeletedProjects(),
  ).pipe(
    Effect.provide(
      Layer.merge(
        Layer.succeed(ReplayStore, bucketReplayStore(bucket)),
        Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
      ),
    ),
  );
  return { left, run, before: yield* left };
});

const PURGED = { dashboards: [], groups: [], objects: [], projects: [2] };

onEachDatabase("The purge after going back a version", (it) => {
  it.effect("leaves a deleted project whole, while retention goes on", () =>
    Effect.gen(function* () {
      const { left, run, before } = yield* start;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* updatedByNewerVersion;
          expect(yield* run).toMatchObject({ recordings: 1 });
          expect(yield* left).toEqual(before);
          expect(
            yield* portableSql(
              "select project_id from basin_retention where expired_before is not null",
            ),
          ).toHaveLength(1);
        }),
      );
      yield* run;
      expect(yield* left).toEqual(PURGED);
    }),
  );

  it.effect("deletes nothing when the check fails", () =>
    Effect.gen(function* () {
      const { left, run, before } = yield* start;
      const purge = yield* Purge;
      const unanswered = yield* Effect.exit(
        Effect.provideService(run, Purge, {
          ...purge,
          outdated: Effect.die(new Error("no answer")),
        }),
      );
      expect(Exit.isFailure(unanswered)).toBe(true);
      expect(yield* left).toEqual(before);
    }),
  );

  it.effect("keeps a project marked when the update comes meanwhile", () =>
    Effect.gen(function* () {
      const { left, run } = yield* start;
      const purge = yield* Purge;
      const scope = yield* Scope.make();
      const update = Effect.provideService(
        updatedByNewerVersion,
        Scope.Scope,
        scope,
      );
      yield* Effect.provideService(run, Purge, {
        ...purge,
        deleting: (landingMs) =>
          Effect.tap(purge.deleting(landingMs), () => update),
      });
      expect(yield* purge.deleting(0)).toEqual([1]);
      yield* Scope.close(scope, Exit.void);
      yield* run;
      expect(yield* left).toEqual(PURGED);
    }),
  );
});

const connection = testDatabaseLayer(1).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
);

layer(PurgePg.pipe(Layer.provideMerge(connection)), {
  excludeTestServices: true,
})("The sign of a newer version on Postgres", (it) => {
  it.effect("counts only beside the app's own tables", () =>
    Effect.gen(function* () {
      const sql = yield* Sql;
      const { outdated } = yield* Purge;
      yield* Effect.acquireRelease(
        sql`create schema elsewhere
          create table openhawk_deletion_level (level integer)`,
        () => Effect.orDie(sql`drop schema elsewhere cascade`),
      );
      yield* sql`set search_path = elsewhere, public`;
      expect(yield* outdated).toBe(false);
      yield* Effect.acquireRelease(
        sql`create table public.openhawk_deletion_level (level integer)`,
        () => Effect.orDie(sql`drop table public.openhawk_deletion_level`),
      );
      expect(yield* outdated).toBe(true);
      yield* sql`set search_path = elsewhere`;
      expect(Exit.isFailure(yield* Effect.exit(outdated))).toBe(true);
    }),
  );
});
