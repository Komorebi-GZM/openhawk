import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { IdentityBuilds } from "./identity-builds.ts";

const LONG_AGO = "2020-01-01T00:00:00.000Z";
const LATER = "2999-01-01T00:00:00.000Z";

const fail = (projectId: number | null, error = "files are gone") =>
  Effect.gen(function* () {
    const held = yield* (yield* IdentityBuilds).recordFailure({
      projectId,
      error,
    });
    return held?.failures ?? null;
  });

const clears = (runFailed = false) =>
  Effect.gen(function* () {
    return (yield* (yield* IdentityBuilds).clearFailure(runFailed)) !== null;
  });

const behind = (project: number, publishedAt: string) =>
  Effect.andThen(
    portableSql(
      `insert into basin_identity_state (project_id) select ${String(project)}
       where not exists (select 1 from basin_identity_state where project_id = ${String(project)})`,
    ),
    portableSql(
      `update basin_identity_state set head = 9, published = 4, published_at = '${publishedAt}'
       where project_id = ${String(project)}`,
    ),
  );

onEachDatabase("identity failures", (it) => {
  it.effect("counts one project's failures and ignores the others'", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* behind(1, LONG_AGO);
      expect(yield* fail(1)).toBe(1);
      expect(yield* fail(2)).toBeNull();
      expect(yield* fail(1)).toBe(2);
      expect(yield* fail(null)).toBe(3);
      expect(yield* fail(1)).toBeNull();
    }),
  );

  it.effect("clears once the project publishes again, not before", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* behind(1, LONG_AGO);
      yield* fail(1);
      expect(yield* clears()).toBe(false);
      yield* behind(1, LATER);
      expect(yield* clears()).toBe(true);
      expect(yield* fail(1)).toBe(1);
    }),
  );

  it.effect("keeps a project's failure while its rebuild is unfinished", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* behind(1, LATER);
      yield* portableSql(
        "insert into basin_identity_candidates (project_id, build_id, capture) values (1, 'b', 1)",
      );
      yield* fail(1);
      expect(yield* clears()).toBe(false);
      yield* portableSql("delete from basin_identity_candidates");
      expect(yield* clears()).toBe(true);
    }),
  );

  it.effect("clears a deleted project's failure", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* behind(1, LONG_AGO);
      yield* fail(1);
      yield* portableSql(`update projects set deleting_at = '${LONG_AGO}'`);
      expect(yield* clears()).toBe(true);
    }),
  );

  it.effect("clears a failure of the whole run after a run that worked", () =>
    Effect.gen(function* () {
      expect(yield* fail(null)).toBe(1);
      expect(yield* clears(true)).toBe(false);
      expect(yield* fail(null)).toBe(2);
      expect(yield* clears()).toBe(true);
    }),
  );
});
