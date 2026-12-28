import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { REPLAY_CLEANUP } from "../server/storage/stream-record.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { at, later } from "../server/testing/fold-pages.ts";
import { block, foldRows, stored } from "../server/testing/fold-records.ts";
import { addProject } from "../server/testing/projects.ts";

onEachDatabase("A page that is set aside", (it) => {
  it.effect("asks again to erase the recordings of a page it sets aside", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* portableSql(`insert into replay_erasures
        (project_id, session_id, erased_at, resweep_done_at) values
        (1, 'hinted', '${at}', '${at}'), (1, 'late', '${at}', '${at}'),
        (1, 'other', '${at}', '${at}')`);
      const outcome = yield* foldRows(
        null,
        1,
        [
          {
            ...block(1, "hinted", "$cleanup", at),
            properties: REPLAY_CLEANUP,
          },
          block(2, "late", "ann", at),
          { ...block(3, "s-1", "ann", at), session_id: "another" },
        ],
        "failing",
      );
      expect(outcome).toMatchObject({ quarantined: [{ projectId: 1 }] });
      expect(
        yield* stored(
          "select session_id, generation from replay_erasures where erased_at is null and resweep_done_at is null order by session_id",
        ),
      ).toEqual([
        { session_id: "hinted", generation: 1 },
        { session_id: "late", generation: 1 },
      ]);
    }),
  );

  it.effect.each([
    ["can't be read", "unreadable"],
    ["can't be folded", "failing"],
  ] as const)(
    "erases a deleted person's recordings that were never listed when their page %s",
    ([, how]) =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* portableSql(`insert into basin_erasure
          (project_id, distinct_id, recordings_through) values (1, 'ann', '${at}')`);
        yield* portableSql(`insert into session_recordings
          (project_id, session_id, distinct_id, first_timestamp, last_timestamp, retention_period_days, first_received_at) values
          (1, 'listed', 'ann', '${at}', '${at}', 30, '${at}'),
          (1, 'taken', 'bob', '${at}', '${at}', 30, '${at}')`);
        yield* portableSql(`insert into session_recording_blocks
          (object_key, project_id, session_id, uuid, start_time, click_count,
            keypress_count, mouse_activity_count, console_log_count,
            console_warn_count, console_error_count, active_milliseconds,
            event_count, size, snapshot_source, snapshot_library)
          select session_id, project_id, session_id,
            '00000000-0000-4000-a000-000000000001', first_timestamp,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 'web', 'web'
          from session_recordings`);
        const rows = [
          block(1, "never-listed", "ann", at),
          block(2, "listed", "ann", at),
          block(3, "taken", "ann", at),
          block(4, "after", "ann", later),
          block(5, "bob's", "bob", at),
        ];
        const outcome = yield* foldRows(
          null,
          1,
          how === "failing"
            ? [
                ...rows,
                { ...block(6, "s-1", "bob", at), session_id: "another" },
              ]
            : rows,
          how === "failing" ? how : { error: "The fold stopped" },
        );
        expect(outcome).toMatchObject({ quarantined: [{ projectId: 1 }] });
        expect(
          yield* stored(
            "select session_id, generation from replay_erasures where erased_at is null order by session_id",
          ),
        ).toEqual([
          { session_id: "listed", generation: 0 },
          { session_id: "never-listed", generation: 0 },
        ]);
        expect(
          yield* stored("select session_id from session_recordings"),
        ).toEqual([{ session_id: "taken" }]);
        expect(
          yield* stored("select session_id from session_recording_blocks"),
        ).toEqual([{ session_id: "taken" }]);
      }),
  );
});
