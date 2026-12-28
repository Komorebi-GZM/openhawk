import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { sqlStateOf } from "../../db/pg.ts";
import type { DeleteFlags } from "../../fold/fold.ts";
import { deletePersons } from "../api/person-deletion.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { projectDeletes } from "../testing/projects.ts";
import { advanceRetention, fenceDeletedProject } from "./erasure-fences.ts";
import { bucketReplayStore, ReplayStore } from "./replay-store.ts";

const PERSON = "00000000-0000-4000-8000-000000000001";
const KEEP_PERSON: DeleteFlags = {
  deleteEvents: true,
  keepPerson: true,
  deleteRecordings: false,
};

const reset = Effect.gen(function* resetErasure() {
  const sql = yield* PgClient.PgClient;
  yield* sql`truncate projects, persons, person_distinct_ids, error_issues,
    basin_erasure, basin_retention restart identity cascade`;
  yield* sql`insert into projects (token, name, event_retention_days)
    values ('one', 'one', 2), ('two', 'two', 2)`;
  yield* sql`insert into persons (project_id, id, root_distinct_id, root_generation) values (1, ${PERSON}, 'a', 0)`;
  yield* sql`insert into person_distinct_ids (project_id, distinct_id, person_id)
    values (1, 'a', ${PERSON}), (1, 'b', ${PERSON})`;
  yield* sql`insert into error_issues (project_id, fingerprint, name,
      description, name_edited, first_seen, last_seen)
    values (1, 'i', 'manual', 'auto', true, now(), now()),
      (2, 'i', 'other', 'other', false, now(), now())`;
});

const erase = (flags: DeleteFlags, distinctIds: readonly string[] = ["a"]) =>
  deletePersons(1, { distinctIds }, flags).pipe(
    Effect.provide(
      Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
    ),
  );

const count = (where: string) =>
  Effect.gen(function* countRows() {
    const sql = yield* PgClient.PgClient;
    const [row] = yield* sql<{ readonly total: number }>`
      select count(*)::int as total from ${sql.literal(where)}`;
    return row?.total ?? 0;
  });

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })("erasure fences", (it) => {
  it.effect("rolls back the erasure fence when the deletion fails", () =>
    Effect.gen(function* test() {
      const sql = yield* PgClient.PgClient;
      yield* sql`create function fail_update() returns trigger language plpgsql
        as $$ begin raise exception 'forced'; end $$`;
      yield* sql`create trigger forced before update on error_issues
        for each statement execute function fail_update()`;
      const failed = yield* Effect.flip(erase(KEEP_PERSON));
      yield* sql`drop trigger forced on error_issues`;
      yield* sql`drop function fail_update()`;
      expect(sqlStateOf(failed)).toBe("P0001");
      expect(yield* count("basin_erasure")).toBe(0);
    }),
  );

  it.effect(
    "fences every alias of the person and clears only that project's generated issue labels",
    () =>
      Effect.gen(function* test() {
        const sql = yield* PgClient.PgClient;
        expect((yield* erase(KEEP_PERSON)).persons_deleted).toBe(0);
        expect(
          yield* sql`select project_id::int as project, distinct_id
            from basin_erasure
            where cutoff_received_at is not null and profiles_through is null
              and recordings_through is null
            order by distinct_id`,
        ).toEqual([
          { project: 1, distinct_id: "a" },
          { project: 1, distinct_id: "b" },
        ]);
        expect(
          yield* sql`select name, description from error_issues
            order by project_id`,
        ).toEqual([
          { name: "manual", description: null },
          { name: "other", description: "other" },
        ]);
      }),
  );

  it.effect(
    "deleting the person and recordings after an events deletion fences profiles and recordings up to its cutoff",
    () =>
      Effect.gen(function* test() {
        yield* erase(KEEP_PERSON);
        const deleted = yield* erase({
          deleteEvents: false,
          keepPerson: false,
          deleteRecordings: true,
        });
        expect(deleted.persons_deleted).toBe(1);
        expect(
          yield* count(`basin_erasure where profiles_through >= cutoff_received_at
            and recordings_through = profiles_through`),
        ).toBe(2);
      }),
  );

  it.effect("fences an unknown distinct id as given", () =>
    Effect.gen(function* test() {
      yield* erase(KEEP_PERSON, ["unknown'"]);
      expect(
        yield* count("basin_erasure where distinct_id = 'unknown'''"),
      ).toBe(1);
    }),
  );

  it.effect("retention only moves forward", () =>
    Effect.gen(function* test() {
      const sql = yield* PgClient.PgClient;
      yield* advanceRetention(sql, 1, "2026-12-12T00:00:00Z");
      yield* advanceRetention(sql, 1, "2026-12-10T00:00:00Z");
      const [row] = yield* sql<{ readonly expired: string }>`
        select to_char(expired_before at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS') as expired
        from basin_retention where project_id = 1`;
      expect(row?.expired).toBe("2026-12-10T00:00:00");
    }),
  );

  it.effect("a deleting project's fence survives the project row", () =>
    Effect.gen(function* test() {
      const sql = yield* PgClient.PgClient;
      yield* advanceRetention(sql, 1, "2026-12-10T00:00:00Z");
      expect(yield* fenceDeletedProject(sql, 1)).toHaveLength(0);
      yield* sql`update projects set deleting_at = now() where id = 1`;
      expect(yield* fenceDeletedProject(sql, 1)).toHaveLength(1);
      yield* Effect.forEach(projectDeletes(1), (statement) =>
        sql.unsafe(statement),
      );
      expect(
        yield* count(`basin_retention where deleted_at is not null
          and expired_before is not null`),
      ).toBe(1);
    }),
  );
});
