import { Context, Schema } from "effect";
import type { Duration, Effect, Option } from "effect";

import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/events-table.ts";
import {
  IDENTITY_BUILD_TABLE,
  IDENTITY_NAMESPACE,
} from "./identity-build-rows.ts";

export class UpkeepFailed extends Schema.TaggedError<UpkeepFailed>()(
  "UpkeepFailed",
  { message: Schema.String },
) {}

export type UpkeepPlace = "catalog" | "events" | "identity";

export const PLACE_NAMES: Record<UpkeepPlace, string> = {
  catalog: "the lake catalog",
  events: `${LAKE_NAMESPACE}.${LAKE_TABLE}`,
  identity: `${IDENTITY_NAMESPACE}.${IDENTITY_BUILD_TABLE}`,
};

export interface Compaction {
  readonly on: boolean;
  readonly targetMb?: number | undefined;
  readonly nextAt?: number | undefined;
  readonly running?: true | undefined;
}

export interface Expiration {
  readonly on: boolean;
  readonly olderThan?: Duration.Duration | undefined;
  readonly keepLast?: number | undefined;
}

export interface UpkeepConfig {
  readonly compaction?: Compaction | undefined;
  readonly expiration?: Expiration | undefined;
  readonly credentialStored?: true | undefined;
}

export class LakeUpkeep extends Context.Service<
  LakeUpkeep,
  {
    readonly read: (
      place: UpkeepPlace,
    ) => Effect.Effect<Option.Option<UpkeepConfig>, UpkeepFailed>;
    readonly write: (
      place: UpkeepPlace,
      config: UpkeepConfig,
    ) => Effect.Effect<void, UpkeepFailed>;
    readonly storeCredential: Effect.Effect<void, UpkeepFailed>;
    readonly redact: (text: string) => string;
  }
>()("openhawk/LakeUpkeep") {}
