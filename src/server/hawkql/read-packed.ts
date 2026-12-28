import { Effect } from "effect";

import type { PackBase, PackPlan } from "./compile/pack.ts";
import { outputNames } from "./compile/select-parts.ts";
import { HawkQLError, internal } from "./errors.ts";
import type { Cell } from "./unpack.ts";
import { unpack } from "./unpack.ts";

const PACKED_TYPES: Readonly<Record<PackBase, string>> = {
  string: "string",
  integer: "int64",
  float: "float64",
  boolean: "bool",
  datetime: "timestamp",
  date: "date",
  array: "list",
};

export interface PackedShape {
  readonly columns: readonly string[];
  readonly types: readonly string[];
  readonly results: readonly (readonly Cell[])[];
  readonly truncated: boolean;
}

const hasMore = (
  pack: PackPlan,
  buckets: readonly Readonly<Record<string, unknown>>[],
): boolean =>
  pack.probe &&
  buckets.reduce((rows, bucket) => rows + Number(bucket["c2"]), 0) >
    pack.offset + pack.limit;

export const packedRows = (
  projectId: number,
  pack: PackPlan,
  buckets: readonly Readonly<Record<string, unknown>>[],
): Effect.Effect<PackedShape, HawkQLError> =>
  unpack(projectId, pack, buckets).pipe(
    Effect.map((rows): PackedShape => ({
      columns: outputNames(pack.columns),
      types: pack.columns.map(({ base }) => PACKED_TYPES[base]),
      results: rows,
      truncated: hasMore(pack, buckets),
    })),
    Effect.mapError((error) =>
      error.status === 503
        ? new HawkQLError({
            status: error.status,
            code: error.code,
            message: error.message,
            cause: internal(`project ${projectId}: ${error.code}`),
          })
        : error,
    ),
  );
