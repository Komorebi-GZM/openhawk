import { expect } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { purgeDeletedProjects } from "../server/storage/project-purge.ts";
import {
  bucketReplayStore,
  ReplayStore,
} from "../server/storage/replay-store.ts";
import {
  bucketSymbolStore,
  SymbolStore,
} from "../server/storage/symbol-store.ts";
import {
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../server/testing/databases.ts";
import { logged } from "../server/testing/logs.ts";
import { memoryBucket } from "../server/testing/memory-bucket.ts";
import { addProject } from "../server/testing/projects.ts";
import { Purge } from "./purge.ts";

const run = purgeDeletedProjects().pipe(
  Effect.map(({ projects }) => projects),
  Effect.provide(
    Layer.mergeAll(
      Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
      Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
    ),
  ),
);

const LATE = [
  [
    "a dashboard, once the project was emptied",
    "project",
    (id: number) =>
      `insert into dashboards (project_id, name) values (${id}, 'late')`,
  ],
  [
    "a tile, before its dashboard is deleted",
    "dashboards",
    (id: number) =>
      `insert into dashboard_tiles (project_id, dashboard_id, insight_id)
        select d.project_id, d.id, i.id from dashboards d
        join insights i on i.project_id = d.project_id where d.project_id = ${id}`,
  ],
] as const;

onEachDatabase("Removing deleted projects", (it) => {
  it.effect.each(LATE)("defers only a project that got %s", ([, step, row]) =>
    logged((lines) =>
      Effect.gen(function* () {
        const purge = yield* Purge;
        const database = yield* TestDatabase;
        yield* addProject("phc_a");
        yield* addProject("phc_b");
        yield* portableSql(
          "insert into dashboards (project_id, name) select id, 'd' from projects",
        );
        yield* portableSql(
          "insert into insights (project_id, short_id) select id, 'i' from projects",
        );
        yield* portableSql(
          "update projects set deleting_at = '2026-01-01T00:00:00.000Z'",
        );
        const late: number[] = [];
        const addRowBefore = <Value, Failure>(
          removes: string,
          id: number,
          removal: Effect.Effect<Value, Failure>,
        ) =>
          Effect.suspend(() => {
            if (late.length > 0 || removes !== step) {
              return removal;
            }
            late.push(id);
            return Effect.andThen(database.run(row(id)), removal);
          });
        const addsLateRow = Purge.of({
          ...purge,
          deleteRows: (table, id, limit) =>
            addRowBefore(table, id, purge.deleteRows(table, id, limit)),
          removeProject: (id) =>
            addRowBefore("project", id, purge.removeProject(id)),
        });
        expect(yield* Effect.provideService(run, Purge, addsLateRow)).toBe(1);
        expect(late).toHaveLength(1);
        expect(yield* purge.projects).toEqual(late);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`"projectId":${late.join()}`);
        expect(yield* run).toBe(1);
        expect(yield* purge.projects).toEqual([]);
      }),
    ),
  );
});
