import { Context, Schema } from "effect";
import type { Effect, Option } from "effect";

import type { DatabaseFailure, QueryFailure } from "../db/failure.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const ReleaseRecord = Schema.Struct({
  id: Schema.String,
  projectId: Schema.Finite,
  hashId: Schema.String,
  version: Schema.String,
  project: Schema.String,
  metadata: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  createdAt: Timestamp,
});
export type ReleaseRecord = typeof ReleaseRecord.Type;

export type NewRelease = Omit<ReleaseRecord, "id" | "createdAt">;

export interface ReleaseFilter {
  readonly projectId: number;
  readonly version: string | undefined;
  readonly project: string | undefined;
}

export interface ReleasePage extends ReleaseFilter {
  readonly limit: number;
  readonly offset: number;
}

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class Releases extends Context.Service<
  Releases,
  {
    readonly byHash: (
      projectId: number,
      hashId: string,
    ) => Answer<Option.Option<ReleaseRecord>>;
    readonly get: (
      projectId: number,
      id: string,
    ) => Answer<Option.Option<ReleaseRecord>>;
    readonly page: (page: ReleasePage) => Answer<readonly ReleaseRecord[]>;
    readonly count: (
      filter: ReleaseFilter,
    ) => Effect.Effect<number, DatabaseFailure>;
    readonly known: (
      projectId: number,
      ids: readonly string[],
    ) => Answer<readonly string[]>;
    readonly create: (
      release: NewRelease,
    ) => Answer<Option.Option<ReleaseRecord>>;
  }
>()("openhawk/Releases") {}
