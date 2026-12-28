import type { DuckDBConnection } from "@duckdb/node-api";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  Config,
  Context,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Schema,
} from "effect";
import { afterAll } from "vitest";

import type { OpenedEvents } from "../../src/server/storage/event-query.contract.ts";
import { EventQuery } from "../../src/server/storage/event-query.ts";
import type { IdentityBuildRow } from "../../src/server/storage/identity-build.ts";
import type { StreamRecord } from "../../src/server/storage/stream-record.ts";
import { duckDbEventQuery } from "../../src/server/testing/duckdb-event-query.ts";
import {
  createTables,
  insertRows,
} from "../../src/server/testing/duckdb-tables.ts";
import type { EngineRun } from "../../src/server/testing/run-on-engine.ts";
import { runOnEngine } from "../../src/server/testing/run-on-engine.ts";

export const duckDbLake = Effect.runSync(
  Config.option(Config.schema(Schema.String, "DUCKDB_ICEBERG_HOST")),
);

export const NAMESPACE = `openhawk_${crypto.randomUUID().replaceAll("-", "")}`;
const TABLES = {
  events: `lake.${NAMESPACE}.events_v1`,
  identityBuilds: `lake.${NAMESPACE}.identity_state`,
};

const attach = (host: string) => [
  "INSTALL iceberg; LOAD iceberg; INSTALL httpfs; LOAD httpfs",
  `CREATE SECRET (TYPE s3, KEY_ID 'local', SECRET 'local-secret', ENDPOINT '${host}:8333', URL_STYLE 'path', USE_SSL false, REGION 'us-east-1')`,
  `ATTACH 'lake' AS lake (TYPE iceberg, URI 'http://${host}:8181/catalog', AUTHORIZATION_TYPE 'none', ACCESS_DELEGATION_MODE 'none')`,
];

const runAll = async (
  connection: DuckDBConnection,
  statements: readonly string[],
) => {
  for (const statement of statements) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    await connection.run(statement);
  }
};

class LakeWriter extends Context.Service<LakeWriter, DuckDBConnection>()(
  "openhawk/testing/LakeWriter",
) {}

const writer = (host: string) =>
  Layer.effect(
    LakeWriter,
    Effect.gen(function* () {
      const instance = yield* Effect.acquireRelease(
        Effect.promise(() => DuckDBInstance.create(":memory:")),
        (opened) =>
          Effect.sync(() => {
            opened.closeSync();
          }),
      );
      const connection = yield* Effect.acquireRelease(
        Effect.promise(() => instance.connect()),
        (opened) =>
          Effect.sync(() => {
            opened.closeSync();
          }),
      );
      yield* Effect.promise(() => runAll(connection, attach(host)));
      yield* Effect.acquireRelease(
        Effect.promise(() => connection.run(`CREATE SCHEMA lake.${NAMESPACE}`)),
        () =>
          Effect.promise(() =>
            runAll(connection, [
              `DROP TABLE IF EXISTS ${TABLES.events}`,
              `DROP TABLE IF EXISTS ${TABLES.identityBuilds}`,
              `DROP SCHEMA lake.${NAMESPACE}`,
            ]),
          ),
      );
      yield* Effect.promise(() => runAll(connection, createTables(TABLES)));
      return connection;
    }),
  );

const lake = ManagedRuntime.make(
  Layer.unwrap(
    Effect.sync(() => {
      const host = Option.getOrThrow(duckDbLake);
      return Layer.merge(
        writer(host),
        duckDbEventQuery({ tables: TABLES, setup: attach(host) }),
      );
    }),
  ),
);
afterAll(() => lake.dispose());

const projects = new Map<string, Promise<number>>();
let nextProject = 0;

const projectFor = (
  records: readonly StreamRecord[],
  builds: readonly IdentityBuildRow[],
) => {
  const key = JSON.stringify([records, builds]);
  const known = projects.get(key);
  if (known !== undefined) {
    return known;
  }
  nextProject += 1;
  const project = 1000 * nextProject;
  const moved = <Row extends { readonly project_id: number }>(row: Row) => ({
    ...row,
    project_id: project + row.project_id,
  });
  const done = lake.runPromise(
    Effect.gen(function* () {
      const connection = yield* LakeWriter;
      yield* Effect.promise(() =>
        runAll(
          connection,
          insertRows(
            TABLES,
            records.map((row) => moved(row)),
            builds.map((row) => moved(row)),
          ),
        ),
      );
      return project;
    }),
  );
  projects.set(key, done);
  return done;
};

export const openDuckDb =
  (standIn: number) =>
  (
    records: readonly StreamRecord[],
    builds: readonly IdentityBuildRow[] = [],
  ): Effect.Effect<OpenedEvents> =>
    Effect.promise(async () => ({
      query: await lake.runPromise(EventQuery),
      project: (await projectFor(records, builds)) + standIn,
    }));

export const runOnDuckDb =
  (standIn: number) =>
  (text: string, records: readonly StreamRecord[], options: EngineRun = {}) =>
    runOnEngine({ open: openDuckDb(standIn)(records) })(text, options);
