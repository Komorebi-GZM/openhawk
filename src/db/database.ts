import { PgClient } from "@effect/sql-pg";
import { Data, Layer, Redacted, Result } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import type { ApiKeys } from "../api-keys/api-keys.ts";
import { ApiKeysD1 } from "../api-keys/layer-d1.ts";
import { ApiKeysPg } from "../api-keys/layer-pg.ts";
import type { Dashboards } from "../dashboards/dashboards.ts";
import { DashboardsD1 } from "../dashboards/layer-d1.ts";
import { DashboardsPg } from "../dashboards/layer-pg.ts";
import type { EventCounts } from "../event-counts/event-counts.ts";
import { EventCountsD1 } from "../event-counts/layer-d1.ts";
import { EventCountsPg } from "../event-counts/layer-pg.ts";
import type { EventErasure } from "../event-erasure/event-erasure.ts";
import { EventErasureD1 } from "../event-erasure/layer-d1.ts";
import { EventErasurePg } from "../event-erasure/layer-pg.ts";
import { FoldThroughObject, foldStub } from "../fold/fold-stub.ts";
import type { CommandObject, FoldNamespace } from "../fold/fold-stub.ts";
import type { Fold, FoldStatus } from "../fold/fold.ts";
import { FoldStatusD1 } from "../fold/layer-d1-status.ts";
import { FoldStatusPg } from "../fold/layer-pg-status.ts";
import { FoldPg } from "../fold/layer-pg.ts";
import type { Groups } from "../groups/groups.ts";
import { GroupsD1 } from "../groups/layer-d1.ts";
import { GroupsPg } from "../groups/layer-pg.ts";
import type { IdentityBuilds } from "../identity-log/identity-builds.ts";
import type { IdentityCandidates } from "../identity-log/identity-candidates.ts";
import type { IdentityLog } from "../identity-log/identity-log.ts";
import { IdentityBuildsD1 } from "../identity-log/layer-d1-builds.ts";
import { IdentityCandidatesD1 } from "../identity-log/layer-d1-candidates.ts";
import { IdentityLogD1 } from "../identity-log/layer-d1.ts";
import { IdentityBuildsPg } from "../identity-log/layer-pg-builds.ts";
import { IdentityCandidatesPg } from "../identity-log/layer-pg-candidates.ts";
import { IdentityLogPg } from "../identity-log/layer-pg.ts";
import type { Issues } from "../issues/issues.ts";
import { IssuesD1 } from "../issues/layer-d1.ts";
import { IssuesPg } from "../issues/layer-pg.ts";
import type { LakeScope } from "../lake-scope/lake-scope.ts";
import { LakeScopeD1 } from "../lake-scope/layer-d1.ts";
import { LakeScopePg } from "../lake-scope/layer-pg.ts";
import { PersonsD1 } from "../persons/layer-d1.ts";
import { PersonsPg } from "../persons/layer-pg.ts";
import type { Persons } from "../persons/persons.ts";
import { ProjectsD1 } from "../projects/layer-d1.ts";
import { ProjectsPg } from "../projects/layer-pg.ts";
import type { Projects } from "../projects/projects.ts";
import { PropertyTypesD1 } from "../property-types/layer-d1.ts";
import { PropertyTypesPg } from "../property-types/layer-pg.ts";
import type { PropertyTypes } from "../property-types/property-types.ts";
import { PurgeD1 } from "../purge/layer-d1.ts";
import { PurgePg } from "../purge/layer-pg.ts";
import type { Purge } from "../purge/purge.ts";
import { QuerySlotsD1 } from "../query-slots/layer-d1.ts";
import { QuerySlotsPg } from "../query-slots/layer-pg.ts";
import type { QuerySlots } from "../query-slots/query-slots.ts";
import { RecordingsD1 } from "../recordings/layer-d1.ts";
import { RecordingsPg } from "../recordings/layer-pg.ts";
import type { Recordings } from "../recordings/recordings.ts";
import { ReleasesD1 } from "../releases/layer-d1.ts";
import { ReleasesPg } from "../releases/layer-pg.ts";
import type { Releases } from "../releases/releases.ts";
import { SymbolSetsD1 } from "../symbol-sets/layer-d1.ts";
import { SymbolSetsPg } from "../symbol-sets/layer-pg.ts";
import type { SymbolSets } from "../symbol-sets/symbol-sets.ts";
import { d1ClientLayer } from "./d1.ts";
import type { D1, D1Binding } from "./d1.ts";
import type { Sql } from "./pg.ts";

const ONE_CONNECTION_PER_REQUEST = 1;

export type DatabaseModules =
  | ApiKeys
  | Dashboards
  | EventCounts
  | EventErasure
  | Fold
  | FoldStatus
  | Groups
  | IdentityBuilds
  | IdentityCandidates
  | IdentityLog
  | Issues
  | LakeScope
  | Persons
  | Projects
  | PropertyTypes
  | Purge
  | QuerySlots
  | Recordings
  | Releases
  | SymbolSets;

export type PgLayer = Layer.Layer<Sql, SqlError>;

export type DatabaseLayer = Layer.Layer<DatabaseModules, SqlError>;

class DatabaseUnconfigured extends Data.TaggedError("DatabaseUnconfigured")<{
  readonly binding: "BASIN_FOLD" | "DATABASE_PROVIDER" | "DB" | "HYPERDRIVE";
  readonly message: string;
}> {}

export type Database = Result.Result<DatabaseLayer, DatabaseUnconfigured>;

export interface DatabaseEnv {
  readonly DATABASE_PROVIDER?: string | undefined;
  readonly DB?: D1Binding | undefined;
  readonly BASIN_FOLD?:
    | FoldNamespace<DurableObjectId, CommandObject>
    | undefined;
  readonly HYPERDRIVE?: Pick<Hyperdrive, "connectionString"> | undefined;
}

export const requestPgLayer = (connectionString: string): PgLayer =>
  PgClient.layer({
    url: Redacted.make(connectionString),
    maxConnections: ONE_CONNECTION_PER_REQUEST,
  });

export const postgresDatabase = <Failure>(pg: Layer.Layer<Sql, Failure>) =>
  Layer.mergeAll(
    ApiKeysPg,
    DashboardsPg,
    EventCountsPg,
    EventErasurePg,
    FoldPg,
    FoldStatusPg,
    GroupsPg,
    IdentityBuildsPg,
    IdentityCandidatesPg,
    IdentityLogPg,
    IssuesPg,
    LakeScopePg,
    PersonsPg,
    ProjectsPg,
    PropertyTypesPg,
    PurgePg,
    QuerySlotsPg,
    RecordingsPg,
    ReleasesPg,
    SymbolSetsPg,
  ).pipe(Layer.provideMerge(pg));

type FoldLayer = Layer.Layer<Fold, never, D1>;

export const d1Database = (
  database: D1Binding,
  fold: FoldLayer,
): DatabaseLayer =>
  Layer.mergeAll(
    ApiKeysD1,
    DashboardsD1,
    EventCountsD1,
    EventErasureD1,
    fold,
    FoldStatusD1,
    GroupsD1,
    IdentityBuildsD1,
    IdentityCandidatesD1,
    IdentityLogD1,
    IssuesD1,
    LakeScopeD1,
    PersonsD1,
    ProjectsD1,
    PropertyTypesD1,
    PurgeD1,
    QuerySlotsD1,
    RecordingsD1,
    ReleasesD1,
    SymbolSetsD1,
  ).pipe(Layer.provide(d1ClientLayer(database)));

const missing = (
  binding: "BASIN_FOLD" | "DB" | "HYPERDRIVE",
  provider: string,
) =>
  Result.fail(
    new DatabaseUnconfigured({
      binding,
      message: `DATABASE_PROVIDER is "${provider}", but the Worker has no ${binding} binding.`,
    }),
  );

const pgLayer = ({ HYPERDRIVE: hyperdrive }: DatabaseEnv) =>
  hyperdrive === undefined
    ? missing("HYPERDRIVE", "postgres")
    : Result.succeed(requestPgLayer(hyperdrive.connectionString));

export const databaseLayer = (
  env: DatabaseEnv,
  foldHere?: FoldLayer,
): Database => {
  switch (env.DATABASE_PROVIDER) {
    case "d1": {
      const { BASIN_FOLD: namespace, DB: database } = env;
      if (database === undefined) {
        return missing("DB", "d1");
      }
      if (foldHere !== undefined) {
        return Result.succeed(d1Database(database, foldHere));
      }
      return namespace === undefined
        ? missing("BASIN_FOLD", "d1")
        : Result.succeed(
            d1Database(
              database,
              FoldThroughObject(() => foldStub(namespace)),
            ),
          );
    }
    case "postgres": {
      return Result.map(pgLayer(env), postgresDatabase);
    }
    case undefined:
    default: {
      return Result.fail(
        new DatabaseUnconfigured({
          binding: "DATABASE_PROVIDER",
          message: `DATABASE_PROVIDER must be "d1" or "postgres", not ${JSON.stringify(env.DATABASE_PROVIDER)}.`,
        }),
      );
    }
  }
};
