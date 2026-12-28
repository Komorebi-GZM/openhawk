import { Cause, Clock, Effect, Exit, Option } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { FoldStatus } from "../../fold/fold.ts";
import { EventTables } from "./event-tables.ts";
import { othersWait } from "./fold-ahead.ts";
import { FoldAttempts } from "./fold-attempts.ts";
import { foldLanes } from "./fold-lanes.ts";
import { foldShare, PAGES_PER_RUN, TICK_DEADLINE_MS } from "./fold-share.ts";
import { FoldPageStats, FoldTelemetry, observeSql } from "./fold-telemetry.ts";
import {
  FOLD_STOPS_AFTER,
  foldPages,
  smallerPages,
  STATUS_ERROR_CHARS,
  STATUS_STOPS_AFTER,
  within,
} from "./page-attempt.ts";

export const markFoldBlocked = (error: string) =>
  Effect.gen(function* () {
    const status = yield* FoldStatus;
    const message = error.slice(0, STATUS_ERROR_CHARS);
    const held = yield* status.block(message);
    yield* Effect.logError(
      "Basin fold blocked; cursor held and retried every tick. Fix the cause below; the block clears on the next successful tick. Rows that cause the failure themselves are quarantined after repeated failures. If the database refuses them for another reason, nothing is quarantined and every project waits.",
      {
        failures: held?.failures,
        blocked_since: held?.blockedSince,
        cursor: held?.cursor ?? null,
        error: message,
      },
    );
  });

const reportQuarantine = Effect.gen(function* () {
  const status = yield* FoldStatus;
  const totals = yield* status.quarantined;
  if (totals !== null && totals.pages > 0) {
    yield* Effect.logError(
      "Basin fold has quarantined pages; see basin_fold_quarantine",
      totals,
    );
  }
});

export const clearFoldBlocked = Effect.gen(function* () {
  const status = yield* FoldStatus;
  const cleared = yield* status.unblock;
  if (cleared !== null) {
    yield* Effect.logInfo("Basin fold unblocked", {
      failures: cleared.failures,
      blocked_since: cleared.blockedSince,
    });
  }
});

const openPositions = Effect.gen(function* () {
  const status = yield* FoldStatus;
  const attempts = yield* FoldAttempts;
  const { cursor, lanes, deleted } = yield* status.positions;
  const gone = new Set(deleted);
  const dropped = lanes.filter(({ projectId }) => gone.has(projectId));
  if (dropped.length > 0) {
    yield* status.dropDeletedLanes;
    yield* Effect.forEach(
      dropped,
      ({ projectId }) => attempts.ofLane(projectId).forget,
    );
  }
  return {
    cursor,
    gone,
    lanes: new Map(
      lanes.flatMap(({ projectId, position }) =>
        gone.has(projectId) ? [] : [[projectId, position] as const],
      ),
    ),
  };
});

const foldFrom = (start: number, telemetry: FoldTelemetry, budget: number) =>
  Effect.gen(function* () {
    const tables = yield* EventTables;
    const { cursor, gone, lanes } = yield* openPositions;
    const table = yield* tables.events;
    const metadata = yield* table.load;
    const covered = yield* (yield* EventErasure).covered;
    const attempts = yield* FoldAttempts;
    const share = foldShare(lanes.keys(), gone, budget);
    const fold = new FoldPageStats();
    telemetry.foldPage = fold;
    const reader = { table, metadata, telemetry, attempts, covered, fold };
    let position = cursor;
    let opens: readonly number[] = [];
    let hasOthers: boolean | undefined;
    let pages = 0;
    let since = yield* Clock.currentTimeMillis;
    const summary = yield* foldPages(
      reader,
      cursor,
      {
        budget,
        deadline: {
          now: Clock.currentTimeMillis,
          startMs: start,
          budgetMs: TICK_DEADLINE_MS,
        },
        wants: (projectId) => !share.skips(projectId),
        ...Option.match(covered, {
          onNone: () => ({}),
          onSome: ({ through }) => ({ lateThrough: through.epochMilliseconds }),
        }),
        done: share.isUsed,
      },
      (expected, attempt, page) =>
        Effect.gen(function* () {
          const skipped = [...lanes.keys()].toSorted(
            (left, right) => left - right,
          );
          const moved = yield* attempt({ skipped, opens });
          if (!moved) {
            return false;
          }
          for (const projectId of opens) {
            if (expected !== null) {
              lanes.set(projectId, expected);
            }
          }
          opens = [];
          position = page.next;
          pages += 1;
          const now = yield* Clock.currentTimeMillis;
          share.spend(page, now - since);
          since = now;
          const [first, ...rest] = share.flooding();
          if (first !== undefined) {
            hasOthers ??=
              lanes.size > 0 ||
              (yield* othersWait(table, metadata, position, first));
            if (hasOthers) {
              opens = [first, ...rest];
              for (const projectId of opens) {
                share.open(projectId);
              }
            }
          }
          return true;
        }),
    );
    telemetry.status = summary.status;
    return { summary, reader, position, lanes, pages: budget - pages };
  });

interface FoldOptions {
  readonly telemetry?: FoldTelemetry;
  readonly pages?: number;
}

const foldMain = (
  start: number,
  { telemetry = new FoldTelemetry(), pages = PAGES_PER_RUN }: FoldOptions,
) =>
  observeSql(telemetry, foldFrom(start, telemetry, pages)).pipe(
    Effect.retry(smallerPages(start)),
    within(FOLD_STOPS_AFTER),
  );

export const consumeBasinUncounted = (options: FoldOptions = {}) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const main = yield* foldMain(start, options);
    yield* foldLanes(start, main, false);
    return main.summary;
  });

export const consumeBasin = (options: FoldOptions = {}) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const exit = yield* Effect.exit(foldMain(start, options));
    if (Exit.isSuccess(exit)) {
      yield* Effect.andThen(clearFoldBlocked, reportQuarantine).pipe(
        within(STATUS_STOPS_AFTER),
        Effect.catchCause((cause) =>
          Effect.logError("Basin fold status update failed", {
            error: Cause.pretty(cause),
          }),
        ),
      );
      yield* foldLanes(start, exit.value, true);
      return exit.value.summary;
    }
    yield* markFoldBlocked(Cause.pretty(exit.cause)).pipe(
      within(STATUS_STOPS_AFTER),
      Effect.catchCause((cause) =>
        Effect.logError("Basin fold blocked; status write failed", {
          error: Cause.pretty(exit.cause),
          status_error: Cause.pretty(cause),
        }),
      ),
    );
    return yield* Effect.failCause(exit.cause);
  });
