import { Effect } from "effect";

import { portableSql } from "./databases.ts";

const literal = (value: string | null) =>
  value === null ? "null" : `'${value.replaceAll("'", "''")}'`;

interface SeededBlock {
  readonly url?: string | null;
  readonly clicks?: number;
  readonly keys?: number;
  readonly mouse?: number;
  readonly errors?: number;
  readonly logs?: number;
  readonly warns?: number;
  readonly activeMs?: number;
  readonly start?: string;
  readonly source?: string;
}

interface SeededRecording {
  readonly project?: number;
  readonly distinctId?: string;
  readonly start?: string;
  readonly end?: string;
  readonly days?: number;
  readonly received?: string;
  readonly created?: string;
  readonly blocks?: readonly SeededBlock[];
}

export const START = "2026-12-10T10:00:00.000Z";

export const seedRecording = (
  session: string,
  {
    project = 1,
    distinctId = "someone",
    start = START,
    end = start,
    days = 30,
    received = START,
    created = START,
    blocks = [],
  }: SeededRecording = {},
) =>
  Effect.gen(function* () {
    yield* portableSql(`insert into session_recordings
      (project_id, session_id, distinct_id, first_timestamp, last_timestamp,
        retention_period_days, first_received_at, created_at)
      values (${project}, ${literal(session)}, ${literal(distinctId)},
        '${start}', '${end}', ${days}, '${received}', '${created}')`);
    for (const [index, block] of blocks.entries()) {
      yield* portableSql(`insert into session_recording_blocks
        (object_key, project_id, session_id, uuid, start_time,
          first_url, click_count, keypress_count, mouse_activity_count,
          console_log_count, console_warn_count, console_error_count,
          active_milliseconds, event_count, size,
          snapshot_source, snapshot_library)
        values ('${index}/${session.replaceAll("'", "")}', ${project},
          ${literal(session)},
          '0193f6d2-0000-7000-8000-${String(index).padStart(12, "0")}',
          '${block.start ?? start}', ${literal(block.url ?? null)},
          ${block.clicks ?? 0}, ${block.keys ?? 0}, ${block.mouse ?? 0},
          ${block.logs ?? 0}, ${block.warns ?? 0}, ${block.errors ?? 0},
          ${block.activeMs ?? 0}, 3, 100,
          ${literal(block.source ?? "web")}, 'posthog-js')`);
    }
  });
