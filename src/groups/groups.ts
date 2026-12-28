import { Context, Schema } from "effect";
import type { Effect, Option } from "effect";

import type { QueryFailure, ScanUnfinished } from "../db/failure.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const GroupRow = Schema.Struct({
  groupTypeIndex: Schema.Finite,
  groupKey: Schema.String,
  groupProperties: Schema.Unknown,
  createdAt: Timestamp,
  createdAtUs: Schema.String,
});
export type GroupRow = typeof GroupRow.Type;

export const GroupTypeRow = Schema.Struct({
  groupType: Schema.String,
  groupTypeIndex: Schema.Finite,
  createdAt: Timestamp,
});
export type GroupTypeRow = typeof GroupTypeRow.Type;

export const GroupReassignment = Schema.Struct({
  index: Schema.Finite,
  from: Schema.String,
  to: Schema.String,
  at: Schema.String,
});
export type GroupReassignment = typeof GroupReassignment.Type;

export interface GroupPage {
  readonly projectId: number;
  readonly typeIndex: number;
  readonly keyPart: string;
  readonly search: string;
  readonly cursor: { readonly micros: number; readonly key: string } | null;
  readonly limit: number;
}

export interface GroupRef {
  readonly projectId: number;
  readonly typeIndex: number;
  readonly key: string;
}

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class Groups extends Context.Service<
  Groups,
  {
    readonly types: (projectId: number) => Answer<readonly GroupTypeRow[]>;
    readonly reassignments: (
      projectId: number,
    ) => Answer<readonly GroupReassignment[]>;
    readonly page: (
      page: GroupPage,
    ) => Effect.Effect<readonly GroupRow[], QueryFailure | ScanUnfinished>;
    readonly get: (group: GroupRef) => Answer<Option.Option<GroupRow>>;
  }
>()("openhawk/Groups") {}
