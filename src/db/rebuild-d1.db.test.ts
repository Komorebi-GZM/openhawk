import { expect, layer } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect, Exit, Layer, Schema } from "effect";

import { PROJECT_TABLES } from "../purge/purge.ts";
import { migratedD1 } from "../server/testing/databases.ts";
import { D1, d1ClientLayer, readRows } from "./d1.ts";

const AT = "2026-12-01T00:00:00.000Z";

const ROWS = [
  "insert into projects (id, token, token_digest, name) values (1, 'phc_a', 'd', 'a')",
  `insert into persons (id, pk, project_id, root_distinct_id, root_generation)
    values ('p', 1, 1, 'u', 0)`,
  `insert into person_distinct_ids (project_id, distinct_id, person_id, seq)
    values (1, 'u', 'p', 1)`,
  `insert into session_recordings (project_id, session_id, distinct_id,
      first_timestamp, last_timestamp, first_received_at)
    values (1, 's', 'u', '${AT}', '${AT}', '${AT}')`,
  `insert into session_recording_blocks values
    ('k', 1, 's', 'b', '${AT}', null, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'web', 'web', '[]')`,
  "insert into dashboards (id, project_id, name) values (1, 1, 'd')",
  "insert into insights (id, project_id, short_id) values (1, 1, 'i')",
  "insert into dashboard_tiles (project_id, dashboard_id, insight_id) values (1, 1, 1)",
  `insert into error_tracking_releases (id, project_id, hash_id, version, project)
    values ('r', 1, 'h', '1', 'app')`,
  `insert into error_tracking_symbol_sets (project_id, ref, release_id, storage_key)
    values (1, 'app.js', 'r', 'k')`,
];

const Named = Schema.Struct({ name: Schema.String });

layer(Layer.unwrap(Effect.map(migratedD1, d1ClientLayer)), {
  excludeTestServices: true,
})("Rebuilding a table on D1", (it) => {
  it.effect("is refused while others refer to it, and changes nothing", () =>
    Effect.gen(function* () {
      const { batch } = yield* D1;
      yield* batch(ROWS.map((row) => sql.raw(row)));
      const contents = batch(
        [
          ...PROJECT_TABLES,
          "projects",
          "retired_tokens",
          "sqlite_master",
          "sqlite_sequence",
        ].map((table) => sql`select * from ${sql.identifier(table)}`),
      );
      const before = yield* contents;
      const referred = yield* readRows(
        batch,
        Named,
        sql`select distinct key."table" as name
          from sqlite_master child join pragma_foreign_key_list(child.name) key
          where child.type = 'table'`,
      );
      expect(referred.map(({ name }) => name)).toContain("projects");
      for (const { name } of referred) {
        const rebuilt = yield* Effect.exit(
          batch(
            [
              "pragma foreign_keys = off",
              `create table __new as select * from ${name}`,
              `drop table ${name}`,
              `alter table __new rename to ${name}`,
              "pragma foreign_keys = on",
            ].map((statement) => sql.raw(statement)),
          ),
        );
        expect(Exit.isFailure(rebuilt), name).toBe(true);
        expect(yield* contents).toEqual(before);
      }
    }),
  );
});
