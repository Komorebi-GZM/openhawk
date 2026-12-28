import { Effect } from "effect";

import { portableSql } from "./databases.ts";

const TABLES = [
  "basin_identity_state",
  "basin_identity_builds",
  "basin_identity_candidates",
  "basin_identity_outbox",
];

const each = (statement: (table: string) => string) =>
  Effect.forEach(TABLES, (table) => portableSql(statement(table)));

export const backup = Effect.gen(function* () {
  yield* each((table) => `drop table if exists saved_${table}`);
  yield* each(
    (table) => `create table saved_${table} as select * from ${table}`,
  );
});

export const restore = Effect.gen(function* () {
  yield* each((table) => `delete from ${table}`);
  yield* each((table) => `insert into ${table} select * from saved_${table}`);
  yield* each((table) => `drop table saved_${table}`);
});
