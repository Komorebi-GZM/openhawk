import { Cause, Clock, Duration, Effect, Equal, Option } from "effect";

import { FoldStatus } from "../../fold/fold.ts";
import type { Position } from "./basin-page.ts";
import { FoldAttempts } from "./fold-attempts.ts";
import { TICK_DEADLINE_MS } from "./fold-share.ts";
import { observeSql } from "./fold-telemetry.ts";
import {
  FOLD_STOPS_AFTER,
  foldPages,
  smallerPages,
  STATUS_ERROR_CHARS,
  STATUS_STOPS_AFTER,
  within,
} from "./page-attempt.ts";
import type { Reader } from "./page-attempt.ts";

const markLaneBlocked = (projectId: number, error: string) =>
  Effect.gen(function* () {
    const status = yield* FoldStatus;
    const message = error.slice(0, STATUS_ERROR_CHARS);
    const held = yield* status.block(message, projectId);
    yield* Effect.logError(
      "Basin fold blocked for one project that is processed separately; other projects go on. See basin_lanes",
      {
        project_id: String(projectId),
        failures: held?.failures,
        blocked_since: held?.blockedSince,
        cursor: held?.cursor ?? null,
        error: message,
      },
    );
  });

export interface MainRun {
  readonly reader: Reader;
  readonly position: Position | null;
  readonly lanes: ReadonlyMap<number, Position>;
  readonly pages: number;
}

const foldLane = (
  { reader, position }: MainRun,
  projectId: number,
  { budget, budgetMs }: { readonly budget: number; readonly budgetMs: number },
) =>
  Effect.gen(function* () {
    const lane = (yield* (yield* FoldStatus).positions).lanes.find(
      (saved) => saved.projectId === projectId,
    );
    if (lane === undefined || position === null) {
      return 0;
    }
    const attempts = (yield* FoldAttempts).ofLane(projectId);
    let pages = 0;
    let reached = lane.position;
    yield* foldPages(
      { ...reader, attempts, covered: Option.none() },
      lane.position,
      {
        budget,
        deadline: {
          now: Clock.currentTimeMillis,
          startMs: yield* Clock.currentTimeMillis,
          budgetMs,
          commitReserveMs: 0,
        },
        wants: (id) => Number(id) === projectId,
        until: position,
      },
      (_expected, attempt, page) =>
        attempt({ lane: projectId }).pipe(
          Effect.tap((moved) =>
            Effect.sync(() => {
              pages += 1;
              reached = moved ? page.next : reached;
            }),
          ),
        ),
    );
    if (Equal.equals(reached, position)) {
      yield* attempts.forget;
    }
    return pages;
  });

const ROTATES_EVERY_MS = 60_000;

export const foldLanes = (start: number, main: MainRun, isCounted: boolean) =>
  observeSql(
    main.reader.telemetry,
    Effect.gen(function* () {
      const ids = [...main.lanes.keys()].toSorted(
        (left, right) => left - right,
      );
      const first =
        Math.floor(start / ROTATES_EVERY_MS) % Math.max(1, ids.length);
      let { pages } = main;
      for (const [index, projectId] of [
        ...ids.slice(first),
        ...ids.slice(0, first),
      ].entries()) {
        const now = yield* Clock.currentTimeMillis;
        const left = TICK_DEADLINE_MS - (now - start);
        if (left <= 0 || pages <= 0) {
          return;
        }
        const waiting = ids.length - index;
        pages -= yield* foldLane(main, projectId, {
          budget: Math.ceil(pages / waiting),
          budgetMs: left / waiting,
        }).pipe(
          Effect.retry(smallerPages(start)),
          within(
            Duration.subtract(FOLD_STOPS_AFTER, Duration.millis(now - start)),
          ),
          Effect.catchCause((cause) =>
            (isCounted
              ? markLaneBlocked(projectId, Cause.pretty(cause))
              : Effect.logError("Basin fold failed for one project", {
                  project_id: String(projectId),
                  error: Cause.pretty(cause),
                })
            ).pipe(
              within(STATUS_STOPS_AFTER),
              Effect.catchCause((failure) =>
                Effect.logError("Basin fold blocked; status write failed", {
                  error: Cause.pretty(cause),
                  status_error: Cause.pretty(failure),
                }),
              ),
              Effect.as(1),
            ),
          ),
        );
      }
    }),
  );
