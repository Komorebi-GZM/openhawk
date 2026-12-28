import { clockJumpMs } from "../../shared/recording-clock.ts";
import type {
  BlockCounts,
  BlockRow,
  DecodedBlock,
  ProjectRows,
  SnapshotRow,
} from "../page.ts";
import type { ProjectSnapshot, StoredRecording } from "./snapshot.ts";
import { earlier, later, pairKey, spanOf } from "./snapshot.ts";

interface Tombstone {
  readonly sessionId: string;
  readonly generation: number;
}

interface CountedBlock extends Omit<BlockRow, "snapshots">, BlockCounts {
  readonly start_time: string;
  readonly snapshot_uuids: readonly string[];
}

export interface RecordingWrites {
  readonly tombstones: readonly Tombstone[];
  readonly dropped: readonly string[];
  readonly recordings: readonly (StoredRecording & {
    readonly sessionId: string;
  })[];
  readonly blocks: readonly CountedBlock[];
}

const erasuresOf = (snapshot: ProjectSnapshot) => {
  const added = new Map<string, number>();
  const known = (sessionId: string) =>
    added.has(sessionId) ||
    (snapshot.sessions.get(sessionId)?.erasureGeneration ?? null) !== null;
  return {
    known,
    reopen: (sessionIds: Iterable<string>) => {
      for (const sessionId of new Set(sessionIds)) {
        if (known(sessionId)) {
          added.set(sessionId, (added.get(sessionId) ?? 0) + 1);
        }
      }
    },
    raise: (sessionIds: Iterable<string>) => {
      for (const sessionId of new Set(sessionIds)) {
        added.set(
          sessionId,
          known(sessionId) ? (added.get(sessionId) ?? 0) + 1 : 0,
        );
      }
    },
    tombstones: () =>
      Array.from(added, ([sessionId, generation]) => ({
        sessionId,
        generation,
      })),
  };
};

const onClock =
  (usual: number) =>
  (block: DecodedBlock): DecodedBlock => {
    const jumpMs = clockJumpMs(block.clock_error_minutes, usual);
    const moved = (time: string) =>
      new Date(Date.parse(time) + jumpMs).toISOString();
    return jumpMs === 0
      ? block
      : {
          ...block,
          snapshots: block.snapshots.map((snapshot) => ({
            ...snapshot,
            start_time: moved(snapshot.start_time),
            session_first: moved(snapshot.session_first),
            session_last: moved(snapshot.session_last),
          })),
        };
  };

const countedBlock = (
  { snapshots: _sent, ...block }: DecodedBlock,
  fresh: readonly [SnapshotRow, ...SnapshotRow[]],
): CountedBlock => {
  const total = (name: keyof BlockCounts) =>
    fresh.reduce((sum, snapshot) => sum + snapshot[name], 0);
  return {
    ...block,
    start_time:
      spanOf(fresh.map(({ start_time }) => start_time))?.first ??
      fresh[0].start_time,
    click_count: total("click_count"),
    keypress_count: total("keypress_count"),
    mouse_activity_count: total("mouse_activity_count"),
    console_log_count: total("console_log_count"),
    console_warn_count: total("console_warn_count"),
    console_error_count: total("console_error_count"),
    active_milliseconds: total("active_milliseconds"),
    event_count: total("event_count"),
    snapshot_uuids: fresh.map(({ uuid }) => uuid),
  };
};

const creditedRecording = (
  stored: StoredRecording | null,
  [first, ...others]: readonly DecodedBlock[],
  fresh: readonly SnapshotRow[],
  retentionPeriodDays: number,
): StoredRecording | null => {
  const begun = spanOf(fresh.map(({ session_first }) => session_first))?.first;
  const ended = spanOf(fresh.map(({ session_last }) => session_last))?.last;
  if (first === undefined) {
    return stored;
  }
  const receivedAt = spanOf(
    [first, ...others].map((block) => block.received_at),
  );
  const held = stored ?? {
    distinctId: first.distinct_id,
    firstTimestamp: begun ?? first.received_at,
    lastTimestamp: ended ?? first.received_at,
    retentionPeriodDays,
    clockErrorMinutes: first.clock_error_minutes,
    lastDeviceTime: null,
    firstReceivedAt: first.received_at,
  };
  return {
    ...held,
    firstTimestamp: earlier(held.firstTimestamp, begun ?? null),
    lastTimestamp: later(held.lastTimestamp, ended ?? null),
    lastDeviceTime:
      spanOf([
        ...(held.lastDeviceTime === null ? [] : [held.lastDeviceTime]),
        ...fresh.map(({ device_time }) => device_time),
      ])?.last ?? null,
    firstReceivedAt: earlier(held.firstReceivedAt, receivedAt?.first ?? null),
  };
};

export const foldRecordings = (
  { cleanup }: ProjectRows,
  retired: readonly DecodedBlock[],
  live: readonly DecodedBlock[],
  snapshot: ProjectSnapshot,
): RecordingWrites => {
  const erasures = erasuresOf(snapshot);
  erasures.reopen(cleanup);
  const doomed = retired.filter((block) => {
    const stored = snapshot.sessions.get(block.session_id)?.recording ?? null;
    return stored === null || stored.distinctId === block.distinct_id;
  });
  erasures.raise(doomed.map((block) => block.session_id));
  const recordings: RecordingWrites["recordings"][number][] = [];
  const blocks: CountedBlock[] = [];
  for (const [sessionId, sent] of Map.groupBy(
    live,
    (block) => block.session_id,
  )) {
    if (erasures.known(sessionId)) {
      continue;
    }
    const stored = snapshot.sessions.get(sessionId)?.recording ?? null;
    const received = sent.map(
      onClock(stored?.clockErrorMinutes ?? sent[0]?.clock_error_minutes ?? 0),
    );
    const counted = new Set<string>();
    const fresh: SnapshotRow[] = [];
    for (const block of received) {
      const [first, ...others] = block.snapshots.filter(({ uuid }) => {
        const isNew =
          !counted.has(uuid) && !snapshot.counted.has(pairKey(sessionId, uuid));
        counted.add(uuid);
        return isNew;
      });
      if (first !== undefined) {
        fresh.push(first, ...others);
        blocks.push(countedBlock(block, [first, ...others]));
      }
    }
    const recording = creditedRecording(
      stored,
      received,
      fresh,
      snapshot.project?.replayRetentionDays ?? 0,
    );
    if (recording !== null) {
      recordings.push({ sessionId, ...recording });
    }
  }
  erasures.reopen(live.map((block) => block.session_id));
  return {
    tombstones: erasures.tombstones(),
    dropped: [...new Set(doomed.map((block) => block.session_id))],
    recordings,
    blocks,
  };
};
