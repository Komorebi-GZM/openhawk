import { Cause, Clock, Duration, Effect } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError, tableError } from "../../cloud/lake/iceberg.ts";
import { FoldStatus } from "../../fold/fold.ts";
import type { Position } from "./basin-page.ts";
import { pendingSnapshots } from "./basin-snapshots.ts";

export type FoldLag =
  | {
      readonly kind: "read";
      readonly oldestUnfolded: Duration.Duration;
      readonly oldestInLane: Duration.Duration;
    }
  | { readonly kind: "unread"; readonly reason: string }
  | { readonly kind: "paused"; readonly reason: string };

export const unreadLag = (reason: string): FoldLag => ({
  kind: "unread",
  reason,
});

const RECEIPTS_WAIT_OVER = Duration.days(1);

export const receiptsWait = (lag: FoldLag) =>
  lag.kind !== "read" ||
  Duration.isGreaterThan(
    Duration.max(lag.oldestUnfolded, lag.oldestInLane),
    RECEIPTS_WAIT_OVER,
  );

const unreadFrom = <Failure>(cause: Cause.Cause<Failure>) => {
  const error = Cause.squash(cause);
  return unreadLag(error instanceof Error ? error.message : String(error));
};

const lagAt = (loaded: TableMetadata, position: Position | null) =>
  Effect.gen(function* () {
    const pending = yield* Effect.fromResult(
      pendingSnapshots(loaded, position),
    ).pipe(
      Effect.mapError(
        tableError("the fold's pending snapshots can't be listed"),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    let earliest = now;
    for (const snapshot of pending) {
      const committed: unknown = snapshot["timestamp-ms"];
      if (typeof committed !== "number" || !Number.isSafeInteger(committed)) {
        return yield* new LakeTableError({
          message: `snapshot ${String(snapshot["snapshot-id"])} has no commit time`,
        });
      }
      earliest = Math.min(earliest, committed);
    }
    return Duration.millis(now - earliest);
  });

export const readFoldLag = <Failure, Requirements>(
  metadata: Effect.Effect<TableMetadata, Failure, Requirements>,
) =>
  Effect.gen(function* readLag() {
    const { cursor, lanes } = yield* (yield* FoldStatus).positions;
    const loaded = yield* metadata;
    let oldestInLane = Duration.zero;
    for (const { position } of lanes) {
      const lag = yield* lagAt(loaded, position);
      oldestInLane = Duration.max(oldestInLane, lag);
    }
    return {
      kind: "read",
      oldestUnfolded: yield* lagAt(loaded, cursor),
      oldestInLane,
    } satisfies FoldLag;
  }).pipe(Effect.catchCause((cause) => Effect.succeed(unreadFrom(cause))));
