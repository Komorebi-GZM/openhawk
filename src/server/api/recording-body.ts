import { DateTime, Option } from "effect";

import type {
  RecordingRow,
  RecordingSummary,
} from "../../recordings/recordings.ts";
import { postHogIsoAt } from "../lib/time.ts";
import type { RecordingPerson } from "./recording-metadata.ts";

export const DAY_MS = 86_400_000;
const ONGOING_MS = 5 * 60 * 1000;

interface Kept {
  readonly firstTimestamp: DateTime.Utc;
  readonly retentionDays: number;
}

export const recordingExpiresAt = (row: Kept): number =>
  Math.floor(DateTime.toEpochMillis(row.firstTimestamp) / DAY_MS) * DAY_MS +
  row.retentionDays * DAY_MS;

const isOngoing = (row: RecordingRow, now: number) =>
  Math.max(
    DateTime.toEpochMillis(row.createdAt),
    DateTime.toEpochMillis(row.lastTimestamp),
  ) >=
  now - ONGOING_MS;

const retentionFields = (row: RecordingRow, now: number) => {
  const expiry = recordingExpiresAt(row);
  return {
    retention_period_days: row.retentionDays,
    expiry_time: postHogIsoAt(expiry),
    recording_ttl: Math.floor(expiry / DAY_MS) - Math.floor(now / DAY_MS),
    ongoing: isOngoing(row, now),
  };
};

const MAX_START_URL = 512;

const summaryFields = (
  summary: RecordingSummary | undefined,
  durationSeconds: number,
) => {
  if (summary === undefined || summary.blocks === 0) {
    return {
      active_seconds: null,
      inactive_seconds: null,
      click_count: null,
      keypress_count: null,
      mouse_activity_count: null,
      console_log_count: null,
      console_warn_count: null,
      console_error_count: null,
      start_url: null,
      snapshot_source: null,
      snapshot_library: null,
      total_size: null,
      event_count: null,
    };
  }
  const activeSeconds = summary.activeMilliseconds / 1000;
  return {
    active_seconds: Math.trunc(activeSeconds),
    inactive_seconds: Math.trunc(Math.max(durationSeconds - activeSeconds, 0)),
    click_count: summary.clickCount,
    keypress_count: summary.keypressCount,
    mouse_activity_count: summary.mouseActivityCount,
    console_log_count: summary.consoleLogCount,
    console_warn_count: summary.consoleWarnCount,
    console_error_count: summary.consoleErrorCount,
    start_url: summary.firstUrl?.slice(0, MAX_START_URL) ?? null,
    snapshot_source: summary.snapshotSource ?? "web",
    snapshot_library: summary.snapshotLibrary,
    total_size: summary.totalSize,
    event_count: summary.eventCount,
  };
};

export interface Listed {
  readonly activityScore: number | null;
  readonly isMatch: boolean;
}

const LISTED_FIELDS = {
  total_size: null,
  event_count: null,
  snapshot_source: "web",
  snapshot_library: null,
} as const;

export const recordingBody = (
  row: RecordingRow,
  summary: Option.Option<RecordingSummary>,
  person: RecordingPerson | undefined,
  now: number,
  listed: Listed | null,
) => {
  const start = DateTime.toEpochMillis(row.firstTimestamp);
  const end = DateTime.toEpochMillis(row.lastTimestamp);
  const duration = Math.floor(end / 1000) - Math.floor(start / 1000);
  const fields = summaryFields(Option.getOrUndefined(summary), duration);
  return {
    id: row.sessionId,
    distinct_id: row.distinctId,
    viewed: false,
    viewers: [],
    recording_duration: duration,
    start_time: postHogIsoAt(start),
    end_time: postHogIsoAt(end),
    ...fields,
    ...(listed === null ? {} : LISTED_FIELDS),
    ...(person === undefined ? {} : { person }),
    ...retentionFields(row, now),
    activity_score: listed?.activityScore ?? null,
    external_references: [],
    matches_filters: listed?.isMatch ?? true,
  };
};
