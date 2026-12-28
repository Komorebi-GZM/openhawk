import { Context, Data } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";

export type SlotPool = "person" | "sql";

interface PoolLimits {
  readonly total: number;
  readonly perProject: number;
  readonly statementMs: number | null;
}

export const SLOT_POOLS: Readonly<Record<SlotPool, PoolLimits>> = {
  sql: { total: 4, perProject: 3, statementMs: null },
  person: { total: 4, perProject: 2, statementMs: 5000 },
};

export type Lane = "api" | "app";

export const LAKE_SLOTS: Readonly<Record<Lane, number>> = { app: 6, api: 3 };
export const LAKE_READ_MS = 60_000;
export const LEASE_MS = LAKE_READ_MS + 5000;

export class SlotsBusy extends Data.TaggedError("SlotsBusy")<{
  readonly full: "pool" | "project";
}> {}

export class QuerySlots extends Context.Service<
  QuerySlots,
  {
    readonly within: <Value, Failure, Requirements>(
      pool: SlotPool,
      projectId: number,
      query: Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.Effect<Value, Failure | QueryFailure | SlotsBusy, Requirements>;
    readonly leased: <Value, Failure, Requirements>(
      lane: Lane,
      projectId: number,
      read: Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.Effect<Value, Failure | QueryFailure | SlotsBusy, Requirements>;
  }
>()("openhawk/QuerySlots") {}
