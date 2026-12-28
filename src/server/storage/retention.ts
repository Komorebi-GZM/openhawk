import { Clock, Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import { Purge } from "../../purge/purge.ts";
import { Recordings } from "../../recordings/recordings.ts";
import type { PendingErasure } from "../../recordings/recordings.ts";
import { isoAt } from "../lib/time.ts";
import { withBlobBudget } from "./blobs.ts";
import {
  ERASURE_LANDING_MS,
  REPLAY_R2_CALLS,
  WORKER_SUBREQUESTS,
  eraseReplays,
  resweepClosedErasures,
} from "./replay-erasures.ts";
import { ReplayStore } from "./replay-store.ts";
import { SymbolStore } from "./symbol-store.ts";

export interface RetentionLimits {
  readonly recordingsPerBatch: number;
  readonly symbolSetsPerBatch: number;
  readonly symbolSetsPerRun: number;
  readonly replayR2Calls: number;
  readonly resweepLandingMs: number;
}

export const RETENTION_LIMITS: RetentionLimits = {
  recordingsPerBatch: 100,
  symbolSetsPerBatch: 100,
  symbolSetsPerRun: 1000,
  replayR2Calls: REPLAY_R2_CALLS,
  resweepLandingMs: ERASURE_LANDING_MS,
};

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUSEKEEPING_INTERVAL_MS = 900_000;
const SYMBOL_SET_RETENTION_MS = 30 * DAY_MS;

export interface RetentionSummary {
  readonly erasedRecordings: number;
  readonly recordings: number;
  readonly replayObjects: number;
  readonly symbolSets: number;
}

const drain = <Failure, Requirements>(
  perBatch: number,
  perRun: number,
  batch: (limit: number) => Effect.Effect<number, Failure, Requirements>,
): Effect.Effect<number, Failure, Requirements> =>
  Effect.gen(function* drainBatches() {
    let total = 0;
    let more = true;
    while (more && total < perRun) {
      const limit = Math.min(perBatch, perRun - total);
      const done = yield* batch(limit);
      total += done;
      more = done === limit;
    }
    return total;
  });

const enforceSymbolSets = Effect.fn("Retention.symbolSets")(
  function* deleteUnusedSets(limits: RetentionLimits) {
    const now = yield* Clock.currentTimeMillis;
    const before = isoAt(now - SYMBOL_SET_RETENTION_MS);
    const purge = yield* Purge;
    const symbols = yield* SymbolStore;
    return yield* drain(
      limits.symbolSetsPerBatch,
      limits.symbolSetsPerRun,
      (limit) => purge.expireSymbolSets(before, limit, symbols.remove),
    );
  },
);

const expireBatch = Effect.fn("Retention.replays")(
  function* deleteExpiredRecordings(
    projectId: number,
    now: string,
    limit: number,
  ) {
    const sessionIds = yield* (yield* Recordings).expired(
      projectId,
      now,
      limit,
    );
    if (sessionIds.length === 0) {
      return { recordings: 0, objects: 0, more: false };
    }
    const expired = yield* (yield* Fold).apply({
      _tag: "ExpireRecordings",
      projectId,
      sessionIds,
      now,
    });
    const { objects, emptied } = yield* eraseReplays(
      yield* ReplayStore,
      expired,
    ).pipe(
      Effect.catchTag("ReplayStoreError", (error) =>
        Effect.logWarning(
          "expired recordings' objects not deleted; the next run tries again",
          error.cause,
        ).pipe(Effect.as({ objects: 0, emptied: [] })),
      ),
    );
    return {
      recordings: expired.length,
      objects,
      more: objects > 0 || emptied.length > 0,
    };
  },
);

const expireRecordings = (
  projectIds: readonly number[],
  now: string,
  limit: number,
) =>
  Effect.gen(function* expireInTurns() {
    let recordings = 0;
    let replayObjects = 0;
    let turns = projectIds;
    while (turns.length > 0) {
      const unfinished: number[] = [];
      for (const projectId of turns) {
        const done = yield* expireBatch(projectId, now, limit).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `expired recordings of project ${projectId} not deleted; the next run tries again`,
              error,
            ).pipe(Effect.as({ recordings: 0, objects: 0, more: false })),
          ),
        );
        recordings += done.recordings;
        replayObjects += done.objects;
        if (done.more) {
          unfinished.push(projectId);
        }
      }
      turns = unfinished;
    }
    return { recordings, replayObjects };
  });

const erasePending = (limit: number) =>
  Effect.gen(function* eraseOneTurn() {
    const recordings = yield* Recordings;
    const replays = yield* ReplayStore;
    const taken = new Map<number, number>();
    const full: number[] = [];
    let after: PendingErasure | undefined;
    let erased = 0;
    let objects = 0;
    let more = true;
    while (more) {
      const page = yield* recordings.pendingErasures({
        limit,
        after,
        skipProjects: full,
      });
      after = page.at(-1);
      const sessions = page.filter((session) => {
        const count = taken.get(session.projectId) ?? 0;
        if (count >= limit) {
          return false;
        }
        taken.set(session.projectId, count + 1);
        if (count + 1 === limit) {
          full.push(session.projectId);
        }
        return true;
      });
      const done = yield* eraseReplays(replays, sessions);
      erased += done.erased;
      objects += done.objects;
      more = page.length === limit && (done.erased > 0 || done.objects > 0);
    }
    return { erased, objects };
  });

const finishErasures = Effect.fn("Retention.erasures")(
  function* finishReplayErasures(limits: RetentionLimits) {
    const replays = yield* ReplayStore;
    yield* withBlobBudget(
      resweepClosedErasures(
        replays,
        limits.recordingsPerBatch,
        limits.replayR2Calls,
        limits.resweepLandingMs,
      ),
      limits.replayR2Calls,
    ).pipe(
      Effect.tap((reswept) =>
        reswept.objects > 0 || !reswept.caughtUp
          ? Effect.logWarning("re-swept closed erasures", reswept)
          : Effect.void,
      ),
      Effect.catchTag("ReplayStoreError", (error) =>
        Effect.logWarning(
          "late objects under closed erasures not deleted; the next run takes the same erasures",
          error.cause,
        ),
      ),
    );
    let erasedSessions = 0;
    let more = true;
    yield* Effect.gen(function* eraseInTurns() {
      while (more) {
        const done = yield* erasePending(limits.recordingsPerBatch);
        erasedSessions += done.erased;
        more = done.erased > 0 || done.objects > 0;
      }
    }).pipe(
      Effect.catchTag("ReplayStoreError", (error) =>
        Effect.logWarning(
          "erased recordings' objects not deleted; the next run tries again",
          error.cause,
        ),
      ),
    );
    return erasedSessions;
  },
);

export const enforceRetention = Effect.fn("enforceRetention")(
  function* enforceRetention(
    now: Date,
    limits: RetentionLimits = RETENTION_LIMITS,
    behind?: boolean,
  ) {
    const at = isoAt(now.getTime());
    const erasedRecordings = yield* withBlobBudget(
      finishErasures(limits),
      limits.replayR2Calls,
    );
    const all = yield* (yield* Purge).projects;
    const first =
      Math.floor(now.getTime() / HOUSEKEEPING_INTERVAL_MS) %
      Math.max(1, all.length);
    const ordered = [...all.slice(first), ...all.slice(0, first)];
    const { recordings, replayObjects } = yield* withBlobBudget(
      expireRecordings(ordered, at, limits.recordingsPerBatch),
      limits.replayR2Calls,
    );
    const fold = yield* Fold;
    yield* Effect.forEach(
      ordered,
      (projectId) =>
        fold.apply({ _tag: "AdvanceRetention", projectId, now: at }),
      { discard: true },
    );
    yield* fold
      .apply({ _tag: "RotateReceipts", behind: behind === true })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Receipt rotation failed, retrying next run",
            error,
          ),
        ),
      );
    const symbolSets = yield* withBlobBudget(
      enforceSymbolSets(limits),
      WORKER_SUBREQUESTS / 20,
    ).pipe(
      Effect.catchTag("SymbolStoreError", (error) =>
        Effect.logWarning("unused symbol sets not deleted", error.cause).pipe(
          Effect.as(0),
        ),
      ),
    );
    const summary: RetentionSummary = {
      erasedRecordings,
      recordings,
      replayObjects,
      symbolSets,
    };
    return summary;
  },
);
