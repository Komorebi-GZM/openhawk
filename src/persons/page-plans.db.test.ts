import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../server/testing/admin-database.ts";
import { PersonsPg } from "./layer-pg.ts";
import { Persons } from "./persons.ts";
import type { PersonPage } from "./persons.ts";

const NOBODY = "00000000-0000-4000-8000-000000000000";

const LISTED: PersonPage = {
  distinctId: undefined,
  email: undefined,
  search: undefined,
  properties: [],
  limit: 100,
  offset: 0,
};

const seeded = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  yield* sql`set synchronous_commit = on`;
  yield* sql`truncate persons, person_distinct_ids, projects restart identity cascade`;
  yield* sql`insert into projects (token, name) values ('phc_a', 'a')`;
  yield* sql`
    insert into persons (id, project_id, properties, created_at, root_distinct_id, root_generation)
    select gen_random_uuid(), 1,
      jsonb_build_object('seen', (select string_agg(md5(n || '-' || g), '') from generate_series(1, 40) g)),
      now() + n * interval '1 second', n::text, 0
    from generate_series(1, 12000) n`;
  yield* sql`vacuum analyze persons`;
});

const listIndexScans = (page: Partial<PersonPage>) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const persons = yield* Persons;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const scans = sql`
          select pg_stat_get_xact_numscans('persons_list_idx'::regclass)::int as scans`;
        const before = yield* scans;
        const { length } = yield* persons.page(1, { ...LISTED, ...page });
        const after = yield* scans;
        return {
          found: length,
          scans: Number(after[0]?.["scans"]) - Number(before[0]?.["scans"]),
        };
      }),
    );
  });

layer(PersonsPg.pipe(Layer.provideMerge(adminLayer)), {
  excludeTestServices: true,
})("A page of persons on Postgres", (it) => {
  it.effect("walks the list index only for early pages of everyone", () =>
    Effect.gen(function* () {
      yield* seeded;
      for (const offset of [0, 100, 1000]) {
        expect(yield* listIndexScans({ offset })).toEqual({
          found: 100,
          scans: 1,
        });
      }
      expect(yield* listIndexScans({ offset: 6000 })).toEqual({
        found: 100,
        scans: 0,
      });
      const term = "nobody";
      const searches: readonly Partial<PersonPage>[] = [
        { distinctId: term },
        { search: { kind: "partial", term } },
        { search: { kind: "ids", ids: [NOBODY] } },
        { search: { kind: "idsThenContaining", ids: [NOBODY], term } },
        { email: term },
        { properties: [{ key: "code", value: term, operator: "icontains" }] },
      ];
      for (const search of searches) {
        expect(yield* listIndexScans(search)).toEqual({ found: 0, scans: 0 });
      }
    }),
  );
});
