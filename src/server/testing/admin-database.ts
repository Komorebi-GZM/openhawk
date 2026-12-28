import { PgClient } from "@effect/sql-pg";
import { ConfigProvider, Effect, Layer } from "effect";

import { postgresDatabase } from "../../db/database.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { hashedKey } from "./keys.ts";
import { testDatabaseLayer } from "./test-database.ts";

export const KEYS = { 1: "phx_rls_one", 2: "phx_rls_two" } as const;
export const SEED_TIMEOUT_MS = 60_000;

export const adminLayer = postgresDatabase(testDatabaseLayer(1)).pipe(
  Layer.merge(WebCryptoLayer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);

export type TestServices = Layer.Success<typeof adminLayer>;

export const databaseOn = (sql: Effect.Success<typeof PgClient.PgClient>) =>
  Layer.merge(
    postgresDatabase(Layer.succeed(PgClient.PgClient, sql)),
    WebCryptoLayer,
  );

export const adminQuery = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    sql.unsafe<Record<string, unknown>>(text),
  );

const person = (project: number) =>
  `00000000-0000-4000-8000-00000000000${project}`;

const seedProject = (project: 1 | 2) =>
  Effect.map(hashedKey(KEYS[project]), (secretHash) => [
    `insert into persons (id, project_id, root_distinct_id, root_generation, properties)
      values ('${person(project)}', ${project}, 'user-${project}', 0, '{"email": "p${project}@example.com"}')`,
    `insert into person_distinct_ids (project_id, distinct_id, person_id)
      values (${project}, 'user-${project}', '${person(project)}')`,
    `insert into group_type_mappings (project_id, group_type_index, group_type, created_at)
      values (${project}, 0, 'type-p${project}', now())`,
    `insert into groups (project_id, group_type_index, group_key, created_at)
      values (${project}, 0, 'group-p${project}', now())`,
    `insert into error_issues (project_id, fingerprint, name, description, first_seen, last_seen)
      values (${project}, 'fp-${project}', 'issue-p${project}', 'd', now(), now())`,
    `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
      values (${project}, 'session-${project}', 'user-${project}', now(), now(), now())`,
    `insert into session_recording_blocks (object_key, project_id, session_id, uuid, start_time,
        click_count, keypress_count, mouse_activity_count, console_log_count, console_warn_count,
        console_error_count, active_milliseconds, event_count, size,
        snapshot_source, snapshot_library)
      values ('p/${project}/s/session-${project}/fixture', ${project}, 'session-${project}', '00000000-0000-4000-a000-00000000000${project}',
        now(), 0, 0, 0, 0, 0, 0, 0, 0, 0, 'web', 'p${project}')`,
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash)
      values ('fixture-owner', ARRAY[${project}], 'key', '${secretHash}')`,
  ]);

export const seedTwoProjects = Effect.gen(function* seed() {
  const sql = yield* PgClient.PgClient;
  yield* sql.unsafe(
    "truncate basin_cursor, basin_lanes, basin_erasure, basin_retention, person_distinct_ids, persons, session_recording_blocks, session_recordings, api_keys, error_issues, groups, group_type_mappings, projects restart identity cascade",
  );
  yield* sql.unsafe(
    "insert into projects (token, name, settings) values ('phc_one', 'one', jsonb_build_object('session_recording_opt_in', true)), ('phc_two', 'two', jsonb_build_object('session_recording_opt_in', true)), ('phc_three', 'three', jsonb_build_object('session_recording_opt_in', true))",
  );
  for (const statement of [
    ...(yield* seedProject(1)),
    ...(yield* seedProject(2)),
  ]) {
    yield* sql.unsafe(statement);
  }
}).pipe(Effect.provide(Layer.merge(adminLayer, WebCryptoLayer)));
