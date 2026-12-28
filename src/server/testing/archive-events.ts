import { createHash } from "node:crypto";

import { Effect } from "effect";

import type { StreamRecord } from "../storage/stream-record.ts";
import * as app from "./app.ts";
import { withIssueArchive } from "./issue-archive.ts";
import { sentRows } from "./projected-stream.ts";

export const archiveCall = (...args: Parameters<typeof app.call>) =>
  withIssueArchive(app.call(...args));

export const archiveRow = (
  index: number,
  event: string,
  timestamp: string,
  properties: string,
  { distinctId = "ana", project = 1 } = {},
): StreamRecord => ({
  project_id: project,
  uuid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
  event,
  distinct_id: distinctId,
  properties,
  timestamp,
  received_at: new Date().toISOString(),
  session_id: null,
  fingerprint: event === "$exception" ? "paging" : null,
  kind: "event",
  request_index: index,
});

const digest = (event: string) => createHash("md5").update(event).digest("hex");
export const stored = Effect.sync(() =>
  sentRows
    .toSorted(
      (left, right) =>
        right.timestamp.localeCompare(left.timestamp) ||
        right.uuid.localeCompare(left.uuid) ||
        digest(right.event).localeCompare(digest(left.event)),
    )
    .map((row) => `${row.uuid} ${row.event}`),
);
