import { Duration, Effect, Schedule } from "effect";
import { isSqlError, StatementTimeoutError } from "effect/sql/SqlError";

import { ScanUnfinished } from "../../db/failure.ts";
import { QuerySlots, SlotsBusy } from "../../query-slots/query-slots.ts";
import type { Lane, SlotPool } from "../../query-slots/query-slots.ts";
import { withinDeadline } from "../hawkql/admission.ts";
import { keptAlive } from "../http/request-services.ts";
import type { Caller } from "./auth.ts";
import { ApiError, queryTimeout } from "./errors.ts";

const BUSY: Readonly<Record<SlotPool, string>> = {
  sql: "Too many SQL queries are running",
  person: "Too many person queries are running",
};

const LAKE_WAITS: Readonly<Record<Lane, Duration.Duration>> = {
  app: Duration.seconds(30),
  api: Duration.seconds(5),
};

const SLOT_WAIT = Duration.seconds(5);
const WAIT_SPACING = Duration.millis(500);

const RETRY_AFTER_SECONDS = 2;

const throttled = (pool: SlotPool, { full }: SlotsBusy) =>
  new ApiError({
    status: 429,
    type: "throttled_error",
    code: "throttled",
    detail: `${BUSY[pool]}${full === "project" ? " for this project" : ""}.`,
    retryAfterSeconds: RETRY_AFTER_SECONDS,
  });

const refusing =
  (pool: SlotPool) =>
  <Success, Failure, Requirements>(
    query: Effect.Effect<Success, Failure | SlotsBusy, Requirements>,
  ) =>
    Effect.mapError(query, (error) =>
      error instanceof SlotsBusy ? throttled(pool, error) : error,
    );

const waitingFor =
  (wait: Duration.Duration) =>
  <Success, Failure, Requirements>(
    attempt: Effect.Effect<Success, Failure, Requirements>,
  ) =>
    Effect.retry(attempt, {
      schedule: Schedule.spaced(WAIT_SPACING).pipe(
        Schedule.jittered,
        Schedule.upTo({ duration: wait }),
      ),
      while: (error) => error instanceof SlotsBusy,
    });

export const inQuerySlot = <Success, Failure, Requirements>(
  projectId: number,
  query: Effect.Effect<Success, Failure, Requirements>,
) =>
  Effect.flatMap(QuerySlots, (slots) =>
    slots.within("sql", projectId, query),
  ).pipe(waitingFor(SLOT_WAIT), refusing("sql"));

export const inLakeSlot = <Success, Failure, Requirements>(
  projectId: number,
  lane: Lane,
  read: Effect.Effect<Success, Failure, Requirements>,
) =>
  Effect.flatMap(QuerySlots, (slots) =>
    slots.leased(lane, projectId, read),
  ).pipe(waitingFor(LAKE_WAITS[lane]), refusing("sql"), keptAlive);

export const laneOf = ({ key }: Pick<Caller, "key">): Lane =>
  key === null ? "app" : "api";

export const boundedLakeRead = <Success, Failure, Requirements>(
  projectId: number,
  lane: Lane,
  read: Effect.Effect<Success, Failure, Requirements>,
) => withinDeadline(inLakeSlot(projectId, lane, read));

export const boundedPersonQuery = <Success, Failure, Requirements>(
  projectId: number,
  query: Effect.Effect<Success, Failure, Requirements>,
) =>
  Effect.flatMap(QuerySlots, (slots) =>
    slots.within("person", projectId, query),
  ).pipe(waitingFor(SLOT_WAIT), refusing("person"));

const isUnfinished = (error: unknown) =>
  error instanceof ScanUnfinished ||
  (isSqlError(error) && error.reason instanceof StatementTimeoutError);

export const orTimedOut =
  (detail: string) =>
  <Success, Failure, Requirements>(
    query: Effect.Effect<Success, Failure | ScanUnfinished, Requirements>,
  ) =>
    Effect.catchTag(
      Effect.mapError(query, (error) =>
        isUnfinished(error) ? new ScanUnfinished() : error,
      ),
      "ScanUnfinished",
      () => Effect.fail(queryTimeout(detail)),
    );
