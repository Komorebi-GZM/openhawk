import {
  Cause,
  Clock,
  Data,
  Duration,
  Effect,
  Equal,
  Option,
  Predicate,
} from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import type { Covered } from "../../event-erasure/event-erasure.ts";
import { Fold, FoldStatus, isDataFailure } from "../../fold/fold.ts";
import { pageJson } from "../../fold/page.ts";
import type { FoldPage, PageLanes } from "../../fold/page.ts";
import { consumePages } from "./basin-consumer-source.ts";
import type { PageOptions } from "./basin-consumer-source.ts";
import { CURSOR_ID } from "./basin-cursor.ts";
import { PAGE_ROWS } from "./basin-page.ts";
import type { Page, Position } from "./basin-page.ts";
import type { LakeTable } from "./event-tables.ts";
import type { Attempts } from "./fold-attempts.ts";
import { foldPageOf, isOutage } from "./fold-page.ts";
import type { SetAside } from "./fold-page.ts";
import type { FoldPageStats, FoldTelemetry } from "./fold-telemetry.ts";
import { reopenForLate } from "./late-events.ts";

const SET_ASIDE_AFTER_FAILURES = 3;
const SMALLER_AFTER_STOP = 8;
const STOPS_TO_ONE_ROW = Math.ceil(
  Math.log(PAGE_ROWS) / Math.log(SMALLER_AFTER_STOP),
);
const STOPPED =
  "The fold was stopped or ran out of time each time it folded this row";
const LONG_ATTEMPT_MS = 20_000;
const RUN_STOPS_AFTER = Duration.minutes(3);
export const STATUS_STOPS_AFTER = Duration.minutes(1);
export const STATUS_ERROR_CHARS = 4000;
export const FOLD_STOPS_AFTER = Duration.subtract(
  RUN_STOPS_AFTER,
  STATUS_STOPS_AFTER,
);
const QUERY_CANCELED = "57014";

export interface Reader {
  readonly table: LakeTable;
  readonly metadata: TableMetadata;
  readonly telemetry: FoldTelemetry;
  readonly attempts: Attempts;
  readonly covered: Option.Option<Covered>;
  readonly fold: FoldPageStats;
}

class FoldOutOfTime extends Data.TaggedError("FoldOutOfTime")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

class SmallerPageDue extends Data.TaggedError("SmallerPageDue")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export const within = (duration: Duration.Duration) =>
  Effect.timeoutOrElse({
    duration,
    orElse: () =>
      Effect.fail(
        new FoldOutOfTime({
          message: `stopped after ${Duration.format(duration)}`,
        }),
      ),
  });

const wasStopped = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterrupts(cause) ||
  Option.exists(
    Cause.findErrorOption(cause),
    Predicate.isTagged("FoldOutOfTime"),
  );

const needsSmallerPage = (cause: Cause.Cause<unknown>) =>
  Option.exists(
    Cause.findErrorOption(cause),
    Predicate.isTagged("SmallerPageDue"),
  );

const rowsIn = ({ projects }: FoldPage) =>
  projects.reduce((total, { rows }) => total + rows, 0);

const foldPage = (page: FoldPage, stats?: FoldPageStats) =>
  Effect.gen(function* () {
    const fold = yield* Fold;
    stats?.call(pageJson(page).length);
    const startedAt = yield* Clock.currentTimeMillis;
    return yield* fold.applyPage(page).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          stats?.failed(error.state);
          const took = (yield* Clock.currentTimeMillis) - startedAt;
          const failure = {
            message: `the page failed after ${took} ms: ${error.message}`,
            cause: error,
          };
          if (error.state === QUERY_CANCELED) {
            return yield* new FoldOutOfTime(failure);
          }
          return yield* (took >= LONG_ATTEMPT_MS || !isDataFailure(error)) &&
          rowsIn(page) > 1
            ? new SmallerPageDue(failure)
            : error;
        }),
      ),
    );
  });

const setAside = (
  expected: Position | null,
  page: Page,
  how: SetAside,
  stats?: FoldPageStats,
) =>
  Effect.gen(function* () {
    const input = yield* foldPageOf(expected, page, CURSOR_ID, how);
    const outcome = yield* foldPage(input, stats);
    if (!Predicate.isTagged(outcome, "Applied")) {
      return false;
    }
    for (const entry of outcome.quarantined) {
      yield* Effect.logError(
        "Basin fold page quarantined; its rows stay in the lake, and their persons, issues, counts, identity merges, recordings and erasure cleanup are missing until they are folded again",
        {
          project_id: String(entry.projectId),
          rows: entry.rows,
          sqlstate: entry.sqlstate,
          error: entry.error,
          position: expected,
          next: page.next,
          span: page.span ?? null,
        },
      );
    }
    return true;
  });

const setAsideDue = (expected: Position | null, lane?: number) =>
  Effect.gen(function* () {
    const status = yield* FoldStatus;
    return (
      (yield* status.failuresAt(expected, lane)) >= SET_ASIDE_AFTER_FAILURES
    );
  });

export const commitPage = (
  expected: Position | null,
  page: Page,
  stats?: FoldPageStats,
) =>
  Effect.gen(function* () {
    const moved = yield* foldPageOf(expected, page, CURSOR_ID).pipe(
      Effect.flatMap((input) => foldPage(input, stats)),
      Effect.map(Predicate.isTagged("Applied")),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (
            !wasStopped(cause) &&
            !needsSmallerPage(cause) &&
            !isOutage(cause) &&
            (yield* setAsideDue(expected, page.lane))
          ) {
            return yield* setAside(expected, page, "failing", stats);
          }
          return yield* Effect.failCause(cause);
        }),
      ),
    );
    stats?.result(moved);
    return moved;
  });

const NO_FAILURES = { stops: 0, refusals: 0 };
type Failures = typeof NO_FAILURES;

const failuresAt = (attempts: Attempts, cursor: Position | null) =>
  Effect.gen(function* () {
    const last = yield* attempts.last;
    if (last === null || !Equal.equals(last.cursor, cursor)) {
      return NO_FAILURES;
    }
    return {
      stops: last.stops + (last.running ? 1 : 0),
      refusals: last.refusals,
    };
  });

const pageRows = (smaller: number) =>
  Math.max(1, Math.floor(PAGE_ROWS / SMALLER_AFTER_STOP ** smaller));

const logRefusal = (cause: Cause.Cause<unknown>, smaller: number) =>
  Option.match(
    Option.filter(
      Cause.findErrorOption(cause),
      (error) => error instanceof SmallerPageDue,
    ),
    {
      onNone: () => Effect.void,
      onSome: ({ message }) =>
        Effect.logError(
          "The database refused a page of the Basin fold; folding smaller pages",
          { error: message, rows: pageRows(smaller) },
        ),
    },
  );

const attemptPage = (
  { attempts, covered, fold }: Reader,
  expected: Position | null,
  page: Page,
  { stops, refusals }: Failures,
) =>
  Effect.gen(function* () {
    yield* attempts.save({
      cursor: expected,
      stops,
      refusals,
      running: true,
    });
    const folded =
      stops >= STOPS_TO_ONE_ROW + SET_ASIDE_AFTER_FAILURES
        ? setAside(expected, page, { error: STOPPED }, fold)
        : commitPage(expected, page, fold);
    return yield* Effect.andThen(reopenForLate(covered, page), folded).pipe(
      Effect.tapCause((cause) =>
        wasStopped(cause)
          ? Effect.void
          : Effect.andThen(
              attempts.save({
                cursor: expected,
                stops,
                refusals: needsSmallerPage(cause) ? refusals + 1 : refusals,
                running: false,
              }),
              logRefusal(cause, stops + refusals + 1),
            ),
      ),
    );
  });

export const foldPages = <Failure, Requirements>(
  reader: Reader,
  cursor: Position | null,
  options: Omit<PageOptions, "limit" | "probe">,
  around: (
    expected: Position | null,
    attempt: (lanes: PageLanes) => ReturnType<typeof attemptPage>,
    page: Page,
  ) => Effect.Effect<boolean, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const { table, metadata, telemetry, attempts } = reader;
    const failures = yield* failuresAt(attempts, cursor);
    const limit = pageRows(failures.stops + failures.refusals);
    if (failures.stops > 0) {
      yield* Effect.logError(
        "Basin fold was stopped while it folded a page; folding smaller pages",
        { ...failures, rows: limit, cursor },
      );
    }
    return yield* consumePages(
      table,
      metadata,
      cursor,
      { ...options, limit, probe: telemetry },
      (expected, page) =>
        around(
          expected,
          (lanes) =>
            attemptPage(
              reader,
              expected,
              { ...page, ...lanes },
              Equal.equals(expected, cursor) ? failures : NO_FAILURES,
            ),
          page,
        ),
    );
  });

export const smallerPages = (start: number) => ({
  while: (error: unknown) =>
    Effect.map(
      Clock.currentTimeMillis,
      (now) =>
        Predicate.isTagged(error, "SmallerPageDue") &&
        now - start < LONG_ATTEMPT_MS,
    ),
});
