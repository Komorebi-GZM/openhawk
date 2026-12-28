import { Cause, Effect, Option, Predicate, Result } from "effect";

import { storableText } from "../../db/pg.ts";
import { FoldFailed, isDataFailure } from "../../fold/fold.ts";
import type {
  BlockRow,
  FoldBlock,
  FoldEvent,
  FoldPage,
} from "../../fold/page.ts";
import { typeNotes } from "../../property-types/detect.ts";
import type { TypesOfEvent } from "../../property-types/detect.ts";
import { clockCorrectionMs } from "../../shared/recording-clock.ts";
import { resolvedChunkIdsOf } from "../errors/symbolicate.ts";
import { TEST_ERROR_DISTINCT_ID } from "../errors/test-error.ts";
import { attempt } from "../lib/attempt.ts";
import { isoAt } from "../lib/time.ts";
import type { Page, Position } from "./basin-consumer-source.ts";
import { mergeOf } from "./merge-ids.ts";
import type { PersonOps } from "./person-ops.ts";
import { rowDroppedWhenPersonless } from "./personless-drop.ts";
import type { ProjectedEvent } from "./rows.ts";
import { toRows } from "./rows.ts";
import { REPLAY_CLEANUP, decodeStreamRecord } from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";
import { invalidInfo, parseInfo } from "./stream-replay.ts";
import type { RecordingInfo } from "./stream-replay.ts";
import { record } from "./values.ts";

const eventOf = (row: StreamRecord): ProjectedEvent => ({
  fingerprint: row.fingerprint ?? null,
  token: String(row.project_id),
  uuid: row.uuid,
  event: row.event,
  distinctId: row.distinct_id,
  properties: record(JSON.parse(row.properties)),
  timestamp: row.timestamp,
  receivedAt: row.received_at,
});

const chunkRefsOf = (row: StreamRecord): string[] => {
  if (row.event !== "$exception" || !row.properties.includes('"chunk_id"')) {
    return [];
  }
  let properties: unknown;
  try {
    properties = JSON.parse(row.properties);
  } catch {
    return [];
  }
  return Predicate.isObject(properties) ? resolvedChunkIdsOf(properties) : [];
};

const opsInput = ({ set, setOnce, unset }: PersonOps) =>
  Object.keys(set).length + Object.keys(setOnce).length + unset.length === 0
    ? null
    : { set, set_once: setOnce, unset };

const DAY_MS = 24 * 60 * 60 * 1000;

const utcDayOf = ({ timestamp }: StreamRecord) =>
  Math.floor(Date.parse(timestamp) / DAY_MS);

const eventInput = (
  { row, again }: { readonly row: StreamRecord; readonly again: boolean },
  order: number,
  typesOf: TypesOfEvent,
) =>
  Effect.gen(function* () {
    const event = eventOf(row);
    const types = typesOf({
      event: event.event,
      properties: event.properties,
      receivedMs: Date.parse(event.receivedAt),
    });
    const merge = mergeOf(event);
    const { projectable, issue, ops, groupTypes, group } = yield* toRows(event);
    const chunkRefs = chunkRefsOf(row);
    const input: FoldEvent = {
      pos: order,
      uuid: row.uuid,
      event: row.event,
      distinct_id: row.distinct_id,
      ts: row.timestamp,
      utc_day: utcDayOf(row),
      ...(again && { again }),
      received_at: row.received_at,
      projectable,
      ...(merge && {
        merge_source: merge.source,
        allow_identified: merge.allowIdentified,
      }),
      ...(ops && { makes_person: true, ops: opsInput(ops) }),
      ...(issue && {
        fingerprint: issue.fingerprint,
        issue_name: issue.name,
        issue_description: issue.description,
        severity: issue.severity,
      }),
      ...(groupTypes.length > 0 && { group_types: groupTypes }),
      ...(group && {
        group_type: group.type,
        group_key: group.key,
        group_set: group.properties,
      }),
      ...(chunkRefs.length > 0 && { chunk_refs: chunkRefs }),
      ...(types.length > 0 && { property_types: types }),
    };
    return input;
  });

export const scopedRecordingInfo = (row: StreamRecord) =>
  Result.filterOrFail(
    parseInfo(row.properties),
    (info) =>
      row.kind === "recording" &&
      row.project_id === info.projectId &&
      row.session_id === info.sessionId &&
      row.uuid === info.uuid &&
      row.distinct_id === info.distinctId,
    () => invalidInfo("Recording scope mismatch"),
  );
export const recordingInfo = (input: StreamRecord) =>
  Result.flatMap(decodeStreamRecord(input), scopedRecordingInfo);

export const blockRow = (chunk: RecordingInfo): BlockRow => ({
  session_id: chunk.sessionId,
  uuid: chunk.uuid,
  object_key: chunk.objectKey,
  first_url: chunk.firstUrl,
  size: chunk.size,
  snapshot_source: storableText(chunk.snapshotSource),
  snapshot_library: storableText(chunk.snapshotLibrary),
  clock_error_minutes: chunk.clockErrorMinutes,
  snapshots: chunk.snapshots.map((snapshot) => ({
    uuid: snapshot.uuid,
    start_time: isoAt(snapshot.firstMs),
    device_time: isoAt(
      snapshot.eventCount === 0
        ? 0
        : snapshot.firstMs + clockCorrectionMs(chunk.clockErrorMinutes),
    ),
    session_first: isoAt(snapshot.sessionFirstMs),
    session_last: isoAt(snapshot.sessionLastMs),
    click_count: snapshot.clickCount,
    keypress_count: snapshot.keypressCount,
    mouse_activity_count: snapshot.mouseActivityCount,
    console_log_count: snapshot.consoleLogCount,
    console_warn_count: snapshot.consoleWarnCount,
    console_error_count: snapshot.consoleErrorCount,
    active_milliseconds: snapshot.activeMilliseconds,
    event_count: snapshot.eventCount,
  })),
});

const undecoded = (row: StreamRecord, order: number) => ({
  pos: order,
  distinct_id: row.distinct_id,
  received_at: row.received_at,
  decoded: false as const,
  session_id: row.session_id,
});

const blockInput = (row: StreamRecord, order: number): FoldBlock => {
  const head = undecoded(row, order);
  const block = attempt(
    () => Result.map(recordingInfo(row), blockRow),
    invalidInfo,
  );
  return Result.match(block, {
    onSuccess: (decoded) => ({ ...head, decoded: true, ...decoded }),
    onFailure: () => head,
  });
};

const recordingInput = (
  batch: readonly StreamRecord[],
  inputOf: (row: StreamRecord, order: number) => FoldBlock,
) => {
  const cleanup = new Set<string>();
  const blocks: FoldBlock[] = [];
  for (const row of batch) {
    if (row.kind !== "recording") {
      continue;
    }
    if (row.properties === REPLAY_CLEANUP && row.session_id !== null) {
      cleanup.add(row.session_id);
    } else {
      blocks.push(inputOf(row, blocks.length));
    }
  }
  return { blocks, cleanup: [...cleanup] };
};

const projectInput = (projectId: number, batch: readonly StreamRecord[]) =>
  Effect.gen(function* () {
    const days = new Map<string, readonly number[]>();
    const unique: { readonly row: StreamRecord; readonly again: boolean }[] =
      [];
    for (const row of batch) {
      if (
        row.kind !== "event" ||
        rowDroppedWhenPersonless(row.event, row.properties)
      ) {
        continue;
      }
      const key = JSON.stringify([row.uuid, row.event]);
      const seen = days.get(key) ?? [];
      const day = utcDayOf(row);
      if (!seen.includes(day)) {
        unique.push({ row, again: seen.length > 0 });
        days.set(key, [...seen, day]);
      }
    }
    const typesOf = typeNotes();
    return {
      id: projectId,
      rows: batch.length,
      captured: yield* Effect.forEach(unique, (row, order) =>
        eventInput(row, order, typesOf),
      ),
      ...recordingInput(batch, blockInput),
    };
  });

const ERROR_CHARS = 4000;

const unreadable = (
  projectId: number,
  batch: readonly StreamRecord[],
  error: string,
) =>
  Effect.succeed({
    id: projectId,
    rows: batch.length,
    error,
    ...recordingInput(batch, undecoded),
  });

const setAsideInput = (projectId: number, batch: readonly StreamRecord[]) =>
  projectInput(projectId, batch).pipe(
    Effect.catchCause((cause) =>
      unreadable(projectId, batch, Cause.pretty(cause).slice(0, ERROR_CHARS)),
    ),
  );

export const isOutage = (cause: Cause.Cause<unknown>) =>
  Option.exists(
    Cause.findErrorOption(cause),
    (error) => error instanceof FoldFailed && !isDataFailure(error),
  );

export type SetAside = "failing" | { readonly error: string };

export const foldPageOf = (
  expected: Position | null,
  page: Page,
  cursor: number,
  setAside?: SetAside,
) =>
  Effect.gen(function* () {
    const groups = Map.groupBy(page.rows, (row) => row.project_id);
    const projects = yield* Effect.forEach(
      [...groups].toSorted(([left], [right]) => left - right),
      ([id, batch]) => {
        if (setAside === undefined) {
          return projectInput(id, batch);
        }
        return setAside === "failing"
          ? setAsideInput(id, batch)
          : unreadable(id, batch, setAside.error);
      },
    );
    const { lane, skipped, opens } = page;
    const input: FoldPage = {
      cursor,
      ...(lane !== undefined && { lane }),
      ...(skipped !== undefined && { skipped }),
      ...(opens !== undefined && { opens }),
      expected,
      next: page.next,
      test_id: TEST_ERROR_DISTINCT_ID,
      projects,
      ...(setAside !== undefined && { set_aside: { span: page.span ?? null } }),
    };
    return input;
  });
