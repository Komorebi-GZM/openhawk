import type { Props } from "../page.ts";

interface ErasureFence {
  readonly cutoffReceivedAt: string | null;
  readonly profilesThrough: string | null;
  readonly recordingsThrough: string | null;
  readonly profileGeneration: number;
}

export interface AliasState {
  readonly personId: string | null;
  readonly fence: ErasureFence | null;
}

export interface Person {
  readonly id: string;
  readonly properties: Props;
  readonly createdAt: string;
  readonly isIdentified: boolean;
  readonly lastSeenAt: string | null;
  readonly rootDistinctId: string;
  readonly rootGeneration: number;
}

export interface StoredReceipt {
  readonly utcDay: number;
  readonly receivedAt: string;
}

export interface StoredGroup {
  readonly properties: Props;
  readonly createdAt: string;
}

export interface StoredRecording {
  readonly distinctId: string;
  readonly firstTimestamp: string;
  readonly lastTimestamp: string;
  readonly retentionPeriodDays: number;
  readonly clockErrorMinutes: number;
  readonly lastDeviceTime: string | null;
  readonly firstReceivedAt: string;
}

export interface SessionState {
  readonly recording: StoredRecording | null;
  readonly erasureGeneration: number | null;
}

export interface ProjectSnapshot {
  readonly now: string;
  readonly project: {
    readonly deletingAt: string | null;
    readonly replayRetentionDays: number;
  } | null;
  readonly expiredBefore: string;
  readonly retiredAt: string | null;
  readonly slot: number;
  readonly receipts: ReadonlyMap<string, readonly StoredReceipt[]>;
  readonly hidden: ReadonlyMap<string, string>;
  readonly aliases: ReadonlyMap<string, AliasState>;
  readonly persons: ReadonlyMap<string, Person>;
  readonly idCounts: ReadonlyMap<string, number>;
  readonly mintedIds: ReadonlyMap<string, string>;
  readonly groupTypes: ReadonlyMap<string, number>;
  readonly groups: ReadonlyMap<string, StoredGroup>;
  readonly sessions: ReadonlyMap<string, SessionState>;
  readonly counted: ReadonlySet<string>;
}

export const pairKey = (left: string | number, right: string): string =>
  `${left}\u0000${right}`;

export const fencedAt = (
  receivedAt: string,
  through: string | null | undefined,
): boolean =>
  through !== null && through !== undefined && receivedAt <= through;

export const earlier = <Left extends string | null>(
  left: Left,
  right: string | null,
): Left | string =>
  right !== null && (left === null || right < left) ? right : left;

export const later = <Left extends string | null>(
  left: Left,
  right: string | null,
): Left | string =>
  right !== null && (left === null || right > left) ? right : left;

export const spanOf = (times: readonly string[]) => {
  let first: string | null = null;
  let last: string | null = null;
  for (const time of times) {
    first = earlier(first, time);
    last = later(last, time);
  }
  return first === null || last === null ? null : { first, last };
};
