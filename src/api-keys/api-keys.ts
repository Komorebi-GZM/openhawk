import { Context, Schema } from "effect";
import type { Effect, Option } from "effect";

import type { DatabaseFailure } from "../db/failure.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const KeyRecord = Schema.Struct({
  id: Schema.String,
  ownerId: Schema.String,
  orgId: Schema.NullOr(Schema.String),
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  maskValue: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
  scopedTeams: Schema.Array(Schema.Finite),
  scopedOrganizations: Schema.Array(Schema.String),
  createdAt: Timestamp,
  lastUsedAt: Schema.NullOr(Timestamp),
  lastRolledAt: Schema.NullOr(Timestamp),
});
export type KeyRecord = typeof KeyRecord.Type;

export const KeyCaller = Schema.Struct({
  id: Schema.String,
  ownerId: Schema.String,
  ownerEmail: Schema.NullOr(Schema.String),
  orgId: Schema.NullOr(Schema.String),
  orgName: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
  scopedTeams: Schema.Array(Schema.Finite),
  scopedOrganizations: Schema.Array(Schema.String),
});
export type KeyCaller = typeof KeyCaller.Type;

interface KeyFields {
  readonly label: string;
  readonly description: string | null;
  readonly scopes: readonly string[];
  readonly scopedTeams: readonly number[];
  readonly scopedOrganizations: readonly string[];
}

export type KeyChanges = {
  readonly [Field in keyof KeyFields]?: KeyFields[Field] | undefined;
};

export interface OwnedKey {
  readonly ownerId: string;
  readonly id: string;
}

export interface KeySecret {
  readonly secretHash: string;
  readonly maskValue: string;
}

export interface NewKey extends KeyFields, KeySecret {
  readonly ownerId: string;
  readonly ownerEmail: string | null;
  readonly orgId: string | null;
  readonly orgName: string | null;
}

export class ApiKeys extends Context.Service<
  ApiKeys,
  {
    readonly authenticate: (
      secretHash: string,
    ) => Effect.Effect<Option.Option<KeyCaller>, DatabaseFailure>;
    readonly list: (
      ownerId: string,
    ) => Effect.Effect<readonly KeyRecord[], DatabaseFailure>;
    readonly count: (ownerId: string) => Effect.Effect<number, DatabaseFailure>;
    readonly get: (
      id: string,
      ownerId: string | null,
    ) => Effect.Effect<Option.Option<KeyRecord>, DatabaseFailure>;
    readonly create: (key: NewKey) => Effect.Effect<KeyRecord, DatabaseFailure>;
    readonly update: (
      key: OwnedKey & KeyChanges,
    ) => Effect.Effect<KeyRecord, DatabaseFailure>;
    readonly roll: (
      key: OwnedKey & KeySecret,
    ) => Effect.Effect<KeyRecord, DatabaseFailure>;
    readonly remove: (key: OwnedKey) => Effect.Effect<void, DatabaseFailure>;
  }
>()("openhawk/ApiKeys") {}
