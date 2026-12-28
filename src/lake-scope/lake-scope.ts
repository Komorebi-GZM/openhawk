import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";

const Text = Schema.NullOr(Schema.String);

export const Fence = Schema.Struct({
  distinct_id: Text,
  cutoff: Text,
  floor: Schema.String,
  days: Schema.Finite,
  expired: Text,
  incarnation: Schema.String,
});
export type Fence = typeof Fence.Type;

export const KeyFacts = Schema.Struct({
  incarnation: Text,
  days: Schema.NullOr(Schema.Finite),
  expired: Text,
  retentionDeleted: Text,
  floorDay: Text,
  head: Text,
  erasureEpoch: Text,
  published: Text,
  buildId: Text,
  fences: Schema.String,
  hiddenCopies: Schema.String,
});
export type KeyFacts = typeof KeyFacts.Type;

export class LakeScope extends Context.Service<
  LakeScope,
  {
    readonly policy: (
      projectId: number,
    ) => Effect.Effect<readonly Fence[], QueryFailure>;
    readonly fences: (
      projectId: number,
      limit: number,
    ) => Effect.Effect<readonly Fence[], QueryFailure>;
    readonly keyFacts: (
      projectId: number,
    ) => Effect.Effect<KeyFacts | undefined, QueryFailure>;
  }
>()("openhawk/LakeScope") {}
