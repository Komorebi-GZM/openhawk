import { createHash } from "node:crypto";

import { Predicate } from "effect";

import {
  CLOCK_ERROR,
  clockCorrectionMs,
} from "../../shared/recording-clock.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { formatUuid } from "../lib/uuid.ts";
import type { SnapshotChunk } from "./replay-store.ts";
import { isSessionId } from "./replay-store.ts";
import type { BlockSummary } from "./replay-summary.ts";
import { summarizeBlock, summarizeSnapshots } from "./replay-summary.ts";
import type { ProjectIds } from "./rows.ts";
import { nonEmptyText } from "./values.ts";

interface Line {
  readonly windowId: string;
  readonly data: object;
  readonly time: number;
  readonly owner: string;
}

interface Draft {
  readonly projectId: number;
  readonly sessionId: string;
  readonly sentAt: Map<string, number>;
  readonly distinctId: string;
  readonly snapshotSource: string;
  readonly snapshotLibrary: string;
  readonly clockError: number;
  readonly receivedMs: number;
  readonly lines: Line[];
}

interface SnapshotCounts extends Omit<
  BlockSummary,
  "startMs" | "endMs" | "firstUrl"
> {
  readonly uuid: string;
  readonly firstMs: number;
  readonly sessionFirstMs: number;
  readonly sessionLastMs: number;
}

export interface SessionChunk extends SnapshotChunk {
  readonly distinctId: string;
  readonly snapshotSource: string;
  readonly snapshotLibrary: string;
  readonly clockErrorMinutes: number;
  readonly size: number;
  readonly firstUrl: string | null;
  readonly snapshots: readonly SnapshotCounts[];
}

const MAX_TIME_MS = 8.64e15;

const isTimedFrame = (item: unknown): item is { readonly timestamp: number } =>
  Predicate.hasProperty(item, "timestamp") &&
  typeof item.timestamp === "number" &&
  item.timestamp > 0 &&
  item.timestamp <= MAX_TIME_MS;

const withoutSentError = (frame: object): object => {
  if (!Predicate.hasProperty(frame, CLOCK_ERROR)) {
    return frame;
  }
  const { [CLOCK_ERROR]: _sent, ...kept } = frame;
  return kept;
};

const snapshotItems = (data: unknown): readonly unknown[] => {
  if (Array.isArray(data)) {
    return data;
  }
  return Predicate.isObjectOrArray(data) ? [data] : [];
};

const snapshotSession = (event: IngestEvent): string | undefined => {
  const sessionId = nonEmptyText(event.properties["$session_id"]);
  return sessionId !== undefined && isSessionId(sessionId)
    ? sessionId
    : undefined;
};

const encoder = new TextEncoder();

const MINUTE_MS = 60_000;

const clockErrorMinutes = ({ clockSkewMs = 0 }: IngestEvent): number =>
  Math.round(clockSkewMs / MINUTE_MS);

const MAX_CORRECTED_DISTANCE_MS = 7 * 24 * 60 * 60 * 1000;

const near = (draft: Pick<Draft, "receivedMs">, time: number): boolean =>
  Math.abs(time - draft.receivedMs) < MAX_CORRECTED_DISTANCE_MS;

const ranges = (draft: Draft, startMs: number, endMs: number) => {
  const trusted = near(draft, startMs) && near(draft, endMs);
  return {
    firstMs: startMs,
    sessionFirstMs: trusted ? startMs : draft.receivedMs,
    sessionLastMs: trusted ? endMs : draft.receivedMs,
  };
};

const blockUuid = (uuids: readonly string[]): string => {
  const [first] = uuids;
  return first !== undefined && uuids.length === 1
    ? first
    : formatUuid(
        createHash("sha256").update(uuids.join()).digest("hex").slice(0, 32),
      );
};

const isCorrectable = (
  draft: Draft,
  { startMs, endMs }: BlockSummary,
): boolean => {
  const correctionMs = clockCorrectionMs(draft.clockError);
  return (
    startMs !== undefined &&
    endMs !== undefined &&
    near(draft, startMs - correctionMs) &&
    near(draft, endMs - correctionMs)
  );
};

const correctedBy =
  (clockError: number) =>
  ({ windowId, data, time: sent, owner }: Line): Line => {
    const time = sent - clockCorrectionMs(clockError);
    return {
      windowId,
      data: { ...data, timestamp: time, [CLOCK_ERROR]: clockError },
      time,
      owner,
    };
  };

const snapshotCounts = (
  draft: Draft,
  lines: readonly Line[],
): readonly SnapshotCounts[] => {
  const summaries = summarizeSnapshots(lines);
  return Array.from(draft.sentAt, ([uuid, sentAt]) => {
    const {
      startMs = sentAt,
      endMs = sentAt,
      firstUrl: _url,
      ...counts
    } = summaries.get(uuid) ?? summarizeBlock([]);
    return { uuid, ...ranges(draft, startMs, endMs), ...counts };
  });
};

const toChunk = (draft: Draft): SessionChunk => {
  const sent = draft.lines.toSorted((left, right) => left.time - right.time);
  const appliedError =
    draft.clockError !== 0 && isCorrectable(draft, summarizeBlock(sent))
      ? draft.clockError
      : 0;
  const lines = appliedError === 0 ? sent : sent.map(correctedBy(appliedError));
  const body = lines
    .map((line) => `${JSON.stringify([line.windowId, line.data])}\n`)
    .join("");
  return {
    projectId: draft.projectId,
    sessionId: draft.sessionId,
    startMs: lines.at(0)?.time ?? 0,
    endMs: lines.at(-1)?.time ?? 0,
    uuid: blockUuid([...draft.sentAt.keys()]),
    body,
    distinctId: draft.distinctId,
    snapshotSource: draft.snapshotSource,
    snapshotLibrary: draft.snapshotLibrary,
    clockErrorMinutes: appliedError,
    size: encoder.encode(body).length,
    firstUrl: summarizeBlock(lines).firstUrl,
    snapshots: snapshotCounts(draft, lines),
  };
};

export const toSnapshotChunks = (
  batch: readonly IngestEvent[],
  projectIds: ProjectIds,
): SessionChunk[] => {
  const drafts = new Map<string, Draft>();
  for (const event of batch) {
    const projectId = projectIds.get(event.token);
    const sessionId = snapshotSession(event);
    if (
      event.event !== "$snapshot" ||
      projectId === undefined ||
      sessionId === undefined
    ) {
      continue;
    }
    const items = snapshotItems(event.properties["$snapshot_data"]).filter(
      (item) => isTimedFrame(item),
    );
    if (items.length === 0) {
      continue;
    }
    const key = `${projectId}:${sessionId}`;
    const draft: Draft = drafts.get(key) ?? {
      projectId,
      sessionId,
      sentAt: new Map(),
      distinctId: event.distinctId,
      snapshotSource:
        nonEmptyText(event.properties["$snapshot_source"]) ?? "web",
      snapshotLibrary: nonEmptyText(event.properties["$lib"]) ?? "web",
      clockError: clockErrorMinutes(event),
      receivedMs: Date.parse(event.receivedAt),
      lines: [],
    };
    drafts.set(key, draft);
    const uuid = event.uuid.toLowerCase();
    if (draft.sentAt.has(uuid)) {
      continue;
    }
    draft.sentAt.set(uuid, Date.parse(event.timestamp));
    const windowId = nonEmptyText(event.properties["$window_id"]) ?? sessionId;
    for (const data of items) {
      draft.lines.push({
        windowId,
        data: withoutSentError(data),
        time: data.timestamp,
        owner: uuid,
      });
    }
  }
  return [...drafts.values()].map((draft) => toChunk(draft));
};
