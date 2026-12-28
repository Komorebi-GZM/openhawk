import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Layer } from "effect";

import { ScanUnfinished } from "../db/failure.ts";
import {
  changedBetweenReads,
  Database,
  onceD1Answers,
  reset,
  rows,
  slowPattern,
} from "../server/testing/d1-fold.ts";
import { RecordingsD1 } from "./layer-d1.ts";
import { Recordings } from "./recordings.ts";
import type { RecordingPage } from "./recordings.ts";

const SESSIONS = 600;

const startedAt = (session: string, at: string) =>
  `update session_recordings set first_timestamp = '${at}' where session_id = '${session}'`;

const pageOf = (limit: number): RecordingPage => ({
  projectId: 1,
  now: "2026-12-07T00:00:00.000Z",
  from: null,
  to: null,
  personUuid: null,
  distinctIds: [],
  sessionIds: [],
  personFilters: [{ key: "email", value: "user", operator: "not_icontains" }],
  pageFilters: [],
  anyOf: null,
  order: "start_time",
  direction: "DESC",
  after: null,
  limit,
  offset: 0,
});

const slowRecordings = Effect.andThen(
  reset,
  rows(`insert into session_recordings (project_id, session_id,
    distinct_id, first_timestamp, last_timestamp, first_received_at)
    with recursive numbers(n) as (select 1
      union all select n + 1 from numbers where n < 150)
    select 1, 's-' || n, '${slowPattern.text}',
      '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z'
    from numbers`),
);

const visitedBy = (value: string | string[], limit: number) =>
  onceD1Answers(
    Effect.gen(function* () {
      const recordings = yield* Recordings.pipe(
        Effect.provide(RecordingsD1, { local: true }),
      );
      const found = yield* recordings.page({
        ...pageOf(limit),
        personFilters: [{ key: "distinct_id", value, operator: "regex" }],
      });
      return found.map(({ sessionId }) => sessionId);
    }),
  );

layer(Database, { excludeTestServices: true })("Recordings on D1", (it) => {
  it.effect("list a recording once when it moves between two reads", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* rows(`insert into session_recordings (project_id, session_id,
        distinct_id, first_timestamp, last_timestamp, first_received_at)
        with recursive numbers(n) as (select 1
          union all select n + 1 from numbers where n < ${SESSIONS})
        select 1, 's-' || n, 'user',
          strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', n || ' seconds'),
          '2026-12-02T00:00:00.000Z', '2026-12-01T00:00:00.000Z' from numbers`);
      const recordings = yield* Recordings.pipe(
        Effect.provide(
          RecordingsD1.pipe(
            Layer.provide(
              changedBetweenReads((reads) =>
                reads === 1
                  ? startedAt(`s-${SESSIONS}`, "2026-12-01T00:00:00.000Z")
                  : undefined,
              ),
            ),
          ),
          { local: true },
        ),
      );
      const found = yield* recordings.page(pageOf(SESSIONS + 10));
      const names = found.map(({ sessionId }) => sessionId);
      expect(names).toHaveLength(SESSIONS);
      expect(new Set(names).size).toBe(SESSIONS);
    }),
  );

  it.effect(
    "stop after four seconds of matching a slow pattern",
    () =>
      Effect.gen(function* () {
        yield* slowRecordings;
        const before = yield* Clock.currentTimeMillis;
        const failure = yield* Effect.flip(visitedBy(slowPattern.value, 10));
        expect(failure).toEqual(new ScanUnfinished());
        expect((yield* Clock.currentTimeMillis) - before).toBeLessThan(8000);
      }),
    60_000,
  );

  it.effect("match a quick pattern before a large one that isn't needed", () =>
    Effect.gen(function* () {
      yield* slowRecordings;
      yield* rows(`update session_recordings
        set distinct_id = 'a' || replace(hex(zeroblob(150000)), '0', 'x')
        where session_id = 's-1'`);
      expect(yield* visitedBy(["^a", "b".repeat(1000)], 10)).toEqual(["s-1"]);
    }),
  );

  it.effect("stop matching a slow pattern once the page is full", () =>
    Effect.gen(function* () {
      yield* slowRecordings;
      yield* rows(`update session_recordings
        set distinct_id = printf('%.*c', 1000, 'x') || 'X',
          first_timestamp = '2026-12-01T01:00:00.000Z'
        where session_id = 's-1'`);
      expect(yield* visitedBy(slowPattern.value, 1)).toEqual(["s-1"]);
    }),
  );

  it.effect("fill the page when a recording goes between two reads", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* rows(`insert into session_recordings (project_id, session_id,
        distinct_id, first_timestamp, last_timestamp, first_received_at) values
        (1, 'a', 'user', '2026-12-01T03:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-01T03:00:00.000Z'),
        (1, 'b', 'user', '2026-12-01T02:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-01T02:00:00.000Z'),
        (1, 'c', 'user', '2026-12-01T01:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-01T01:00:00.000Z')`);
      const recordings = yield* Recordings.pipe(
        Effect.provide(
          RecordingsD1.pipe(
            Layer.provide(
              changedBetweenReads((reads) =>
                reads === 1
                  ? "delete from session_recordings where session_id = 'a'"
                  : undefined,
              ),
            ),
          ),
          { local: true },
        ),
      );
      const found = yield* recordings.page(pageOf(2));
      expect(found.map(({ sessionId }) => sessionId)).toEqual(["b", "c"]);
    }),
  );
});
