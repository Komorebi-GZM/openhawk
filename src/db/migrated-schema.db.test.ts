import { expect } from "@effect/vitest";
import { Effect, Exit } from "effect";

import {
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";

const cascades = dialectSql({
  postgres: `select conrelid::regclass::text as "table", conname as key
    from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace
      and (confdeltype <> 'a' or confupdtype <> 'a')`,
  d1: `select child.name as "table", key."from" as key
    from sqlite_master child join pragma_foreign_key_list(child.name) key
    where child.type = 'table'
      and (key.on_delete <> 'NO ACTION' or key.on_update <> 'NO ACTION')`,
});

const references = dialectSql({
  postgres: `select count(*)::int as count from pg_constraint
    where contype = 'f' and connamespace = 'public'::regnamespace`,
  d1: `select count(*) as count from sqlite_master child
    join pragma_foreign_key_list(child.name) key where child.type = 'table'`,
});

const unindexed = dialectSql({
  postgres: `select k.conrelid::regclass::text as "table", k.conname as key
    from pg_constraint k
    where k.contype = 'f' and k.connamespace = 'public'::regnamespace
      and k.confrelid <> 'projects'::regclass
      and not exists (select 1 from pg_index i
        where i.indrelid = k.conrelid and i.indpred is null and i.indisvalid
          and i.indnkeyatts >= cardinality(k.conkey)
          and (i.indkey::int2[])[0:cardinality(k.conkey) - 1] @> k.conkey)`,
  d1: `with refs as (select child.name as "table", key.id as key,
      count(*) as size
    from sqlite_master child join pragma_foreign_key_list(child.name) key
    where child.type = 'table' and key."table" <> 'projects'
    group by child.name, key.id)
    select "table", key from refs r
    where not exists (select 1 from pragma_index_list(r."table") i
      where i.partial = 0 and not exists (
        select 1 from pragma_foreign_key_list(r."table") f
        where f.id = r.key and f."from" not in (
          select c.name from pragma_index_info(i.name) c
          where c.seqno < r.size and c.name is not null)))`,
});

const retire = (build: string, at: string) =>
  Effect.exit(
    portableSql(`insert into basin_identity_builds
      (project_id, build_id, state, retired_at)
      values (1, '${build}', 'retired', ${at})`),
  );

onEachDatabase("The migrated database", (it) => {
  it.effect("changes no rows because a row they refer to is deleted", () =>
    Effect.gen(function* () {
      expect(yield* cascades).toEqual([]);
      expect(yield* references).not.toEqual([{ count: 0 }]);
    }),
  );

  it.effect("finds the rows that refer to a deleted row by an index", () =>
    Effect.gen(function* () {
      expect(yield* unindexed).toEqual([]);
    }),
  );

  it.effect("refuses a retired build that doesn't say since when", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      expect(
        Exit.isSuccess(yield* retire("dated", "'2026-12-07T12:00:00.000Z'")),
      ).toBe(true);
      expect(Exit.isSuccess(yield* retire("undated", "null"))).toBe(false);
    }),
  );
});
