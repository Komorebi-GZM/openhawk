import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { valuesOf } from "../db/d1.ts";
import type { D1 } from "../db/d1.ts";
import { projects, replayErasures } from "../db/tables/sqlite/core.ts";
import { live } from "./layer-d1-record.ts";
import { CaptureRow, RecordingRow, TokenRow } from "./projects.ts";

const erased = (sessions: SQL) =>
  sql`coalesce((
    select json_group_array(${replayErasures.sessionId})
    from ${replayErasures}
    where ${replayErasures.projectId} = ${projects.id}
      and ${replayErasures.sessionId} in ${sessions}
  ), '[]')`
    .mapWith(projects.settings)
    .as("erased");

const tokenColumns = {
  id: sql`cast(${projects.id} as text)`.mapWith(String).as("project_id"),
  digest: projects.tokenDigest,
  anonymizeIps: projects.anonymizeIps,
};

export const captureReads = ({ db, rows }: D1["Service"]) => ({
  byToken: (digest: string) =>
    rows(
      TokenRow,
      db
        .select({ ...tokenColumns, settings: projects.settings })
        .from(projects)
        .where(and(eq(projects.tokenDigest, digest), live)),
    ),
  forRecording: (digest: string, sessions: readonly string[]) =>
    rows(
      RecordingRow,
      db
        .select({
          ...tokenColumns,
          settings: projects.settings,
          erased: erased(valuesOf(sessions)),
        })
        .from(projects)
        .where(and(eq(projects.tokenDigest, digest), live)),
    ),
  forCapture: (
    digests: readonly string[],
    sessions: Readonly<Record<string, readonly string[]>> | null,
  ) =>
    rows(
      CaptureRow,
      db
        .select({
          ...tokenColumns,
          recordingSet:
            sql`json_type(${projects.settings}, '$.session_recording_opt_in') is not null`
              .mapWith(Boolean)
              .as("recording_set"),
          recordingOptIn:
            sql`${projects.settings} -> '$.session_recording_opt_in'`
              .mapWith(projects.settings)
              .as("recording_opt_in"),
          erased: erased(
            sql`(select value from json_each(${JSON.stringify(sessions ?? {})}, '$.' || ${projects.tokenDigest}))`,
          ),
        })
        .from(projects)
        .where(and(inArray(projects.tokenDigest, valuesOf(digests)), live)),
    ),
  erasedSessions: (projectId: number, sessions: readonly string[]) =>
    Effect.map(
      rows(
        Schema.Struct({ sessionId: Schema.String }),
        db
          .select({ sessionId: replayErasures.sessionId })
          .from(replayErasures)
          .where(
            and(
              eq(replayErasures.projectId, projectId),
              inArray(replayErasures.sessionId, valuesOf(sessions)),
            ),
          ),
      ),
      (found) => found.map(({ sessionId }) => sessionId),
    ),
});
