import { Context } from "effect";
import type { Effect } from "effect";

import type {
  LakeTableError,
  Resolver,
  TableMetadata,
} from "../../cloud/lake/iceberg.ts";
import type {
  BuildWriter,
  IdentityBuildFailed,
} from "./identity-build-rows.ts";

export interface LakeTable {
  readonly resolver: Pick<Resolver, "reader">;
  readonly load: Effect.Effect<TableMetadata, LakeTableError>;
}

export class EventTables extends Context.Service<
  EventTables,
  {
    readonly events: Effect.Effect<LakeTable, LakeTableError>;
    readonly identityBuilds: Effect.Effect<BuildWriter, IdentityBuildFailed>;
  }
>()("openhawk/EventTables") {}
