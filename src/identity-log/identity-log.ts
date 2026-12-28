import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";

export const INLINE_THRESHOLD = 256;

export interface IdentityBuild {
  readonly id: string;
  readonly batch: number;
  readonly rows: number;
  readonly checksum: number;
  readonly base?: { readonly rows: number; readonly checksum: number };
}

export interface IdentityState {
  readonly head: number;
  readonly erasureEpoch: number;
  readonly published: number;
  readonly build: IdentityBuild | undefined;
  readonly outbox: number;
}

export const StateRow = Schema.Struct({
  head: Schema.Finite,
  erasureEpoch: Schema.Finite,
  published: Schema.Finite,
  buildId: Schema.NullOr(Schema.String),
  buildBatch: Schema.Finite,
  buildRows: Schema.Finite,
  buildChecksum: Schema.Finite,
  buildBaseRows: Schema.Finite,
  buildBaseChecksum: Schema.Finite,
  outbox: Schema.Finite,
});

export const stateOf = (row: typeof StateRow.Type): IdentityState => ({
  head: row.head,
  erasureEpoch: row.erasureEpoch,
  published: row.published,
  build:
    row.buildId === null
      ? undefined
      : {
          id: row.buildId,
          batch: row.buildBatch,
          rows: row.buildRows,
          checksum: row.buildChecksum,
          base: { rows: row.buildBaseRows, checksum: row.buildBaseChecksum },
        },
  outbox: row.outbox,
});

export const AliasRow = Schema.Struct({
  distinctId: Schema.String,
  key: Schema.NullOr(Schema.String),
  generation: Schema.Finite,
  retired: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        through: Schema.String,
        key: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  cutoff: Schema.NullOr(Schema.String),
});
export type AliasRow = typeof AliasRow.Type;

export const FenceRow = Schema.Struct({
  distinct_id: Schema.String,
  cutoff: Schema.String,
});

export const Change = Schema.Struct({
  distinctId: Schema.String,
  seq: Schema.Finite,
});
export type Change = typeof Change.Type;

export interface DeltaLimits {
  readonly keys: number;
  readonly fences: number;
}

export type LogDelta =
  | { readonly kind: "aliases"; readonly changed: readonly AliasRow[] }
  | {
      readonly kind: "fences";
      readonly erased: readonly AliasRow[];
      readonly fences: readonly (typeof FenceRow.Type)[];
      readonly pending: number;
    }
  | { readonly kind: "tooLarge" };

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class IdentityLog extends Context.Service<
  IdentityLog,
  {
    readonly state: (projectId: number) => Answer<IdentityState | undefined>;
    readonly pin: (
      projectId: number,
      pinId: string,
      pinMs: number,
    ) => Answer<IdentityState | undefined>;
    readonly release: (projectId: number, pinId: string) => Answer<void>;
    readonly aliases: (
      projectId: number,
      ids: readonly string[],
    ) => Answer<readonly AliasRow[]>;
    readonly delta: (
      projectId: number,
      published: number,
      limits: DeltaLimits,
    ) => Answer<LogDelta>;
    readonly pageEnd: (
      projectId: number,
      after: number,
      limit: number,
    ) => Answer<number | undefined>;
    readonly changesAfter: (
      projectId: number,
      seq: number,
      limit: number,
    ) => Answer<readonly Change[]>;
    readonly changesAt: (
      projectId: number,
      seq: number,
    ) => Answer<readonly Change[]>;
    readonly capturedIds: (
      projectId: number,
      capture: number,
      after: string,
      limit: number,
    ) => Answer<readonly string[]>;
  }
>()("openhawk/IdentityLog") {}
