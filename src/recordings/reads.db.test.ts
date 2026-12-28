import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect } from "effect";

import { VISITED_PAGE } from "../server/api/person-filters.ts";
import {
  MeasuredD1,
  rowsReadBy,
  slowed,
  totalOf,
} from "../server/testing/d1-reads.ts";
import { portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { Recordings } from "./recordings.ts";
import type { RecordingPage } from "./recordings.ts";

const SESSIONS = 5000;
const visited = (value: string) => ({
  pageFilters: [{ key: VISITED_PAGE, value, operator: "icontains" as const }],
});
const NEWEST: RecordingPage = {
  projectId: 1,
  now: "2026-12-07T00:00:00.000Z",
  from: null,
  to: null,
  personUuid: null,
  distinctIds: [],
  sessionIds: [],
  personFilters: [],
  pageFilters: [],
  anyOf: null,
  order: "start_time",
  direction: "DESC",
  after: null,
  limit: 20,
  offset: 0,
};

layer(MeasuredD1, { excludeTestServices: true, timeout: 60_000 })(
  "a D1 project with many recordings",
  (it) => {
    it.effect("searches them without one long read", () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* portableSql(`insert into session_recordings (project_id,
          session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
          with recursive numbers(n) as (select 1
            union all select n + 1 from numbers where n < ${SESSIONS})
          select 1, 's-' || n, 'user-' || n,
            strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', n || ' seconds'),
            '2026-12-02T00:00:00.000Z', '2026-12-01T00:00:00.000Z' from numbers`);
        yield* portableSql(`insert into session_recording_blocks (object_key,
          project_id, session_id, uuid, start_time, first_url,
          click_count, keypress_count, mouse_activity_count, console_log_count,
          console_warn_count, console_error_count, active_milliseconds,
          event_count, size, snapshot_source, snapshot_library)
          select session_id, 1, session_id,
            '0193f6d2-0000-7000-8000-000000000000', first_timestamp,
            'https://example.com/' || distinct_id,
            0, 0, 0, 0, 0, 0, 0, 1, 1, 'web', 'posthog-js'
          from session_recordings`);
        const recordings = yield* Recordings;
        const searched = (page: Partial<RecordingPage>) =>
          Effect.map(
            rowsReadBy(slowed(recordings.page({ ...NEWEST, ...page }), 300)),
            ({ value, read }) => ({
              names: value.map(({ sessionId }) => sessionId),
              total: totalOf(read),
              longest: Math.max(...read),
            }),
          );
        const nobody = yield* searched(visited("nobody"));
        expect(nobody.names).toEqual([]);
        expect(nobody.total).toBeGreaterThan(SESSIONS);
        expect(nobody.longest).toBeLessThan(SESSIONS);
        for (const direction of ["ASC", "DESC"] as const) {
          const { names } = yield* searched({
            ...visited("user-47"),
            direction,
          });
          const expected = [
            47,
            ...Arr.range(470, 479),
            ...Arr.range(4700, 4799),
          ].map((session) => `s-${session}`);
          expect(names).toEqual(
            (direction === "ASC" ? expected : expected.toReversed()).slice(
              0,
              20,
            ),
          );
        }
        const early = yield* searched({
          ...visited("nobody"),
          to: "2026-12-01T00:01:40.000Z",
        });
        expect(early.names).toEqual([]);
        expect(early.total).toBeLessThan(SESSIONS);
        for (const direction of ["ASC", "DESC"] as const) {
          const all = yield* searched({
            ...visited("nobody"),
            from: "2026-12-01T00:00:00.000Z",
            to: "2026-12-02T00:00:00.000Z",
            direction,
          });
          expect(all.names).toEqual([]);
          expect(all.longest).toBeLessThan(SESSIONS);
        }
      }),
    );

    it.effect("finds one session or one user without reading the others", () =>
      Effect.gen(function* () {
        const recordings = yield* Recordings;
        for (const page of [
          { sessionIds: ["s-7"] },
          { distinctIds: ["user-7"] },
          { distinctIds: ["user-7"], ...visited("user-7") },
          { sessionIds: ["s-7"], order: "duration" as const },
        ]) {
          const { value, read } = yield* rowsReadBy(
            recordings.page({
              ...NEWEST,
              from: "2026-12-01T00:00:00.000Z",
              ...page,
            }),
          );
          expect(value.map(({ sessionId }) => sessionId)).toEqual(["s-7"]);
          expect(totalOf(read)).toBeGreaterThan(0);
          expect(totalOf(read)).toBeLessThan(200);
        }
      }),
    );
  },
);
