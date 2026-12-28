import { Result } from "effect";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import type { PageLanes } from "../../fold/page.ts";
import { attempt } from "../lib/attempt.ts";
import { scopedRecordingInfo } from "./fold-page.ts";
import {
  decodeStreamRecord,
  originOf,
  REPLAY_CLEANUP,
  STREAM_FIELDS,
} from "./stream-record.ts";
import type { StreamOrigin, StreamRecord } from "./stream-record.ts";
import { invalidInfo } from "./stream-replay.ts";

export interface Position {
  table: string;
  parent: string | null;
  child: string | null;
  offset: number;
}
export type FlushReason =
  | "rows"
  | "bytes"
  | "identities"
  | "projects"
  | "deadline"
  | "file-end"
  | "empty";
export type RejectReason = "stream_record" | "recording_info";
interface PageSpan {
  snapshot: string;
  file: string | null;
  start: number;
  end: number;
  bytes: number;
  reason: FlushReason;
}
export const emptySpan = (snapshot: string): PageSpan => ({
  snapshot,
  file: null,
  start: 0,
  end: 0,
  bytes: 0,
  reason: "empty",
});
export interface PageDecision {
  tickStartMs: number | null;
  budgetMs: number | null;
  commitReserveMs: number | null;
  deadlineDecisionMs: number;
  remainingMs: number | null;
  maxFetchSoFarMs: number;
  maxCommitSoFarMs: number;
}
export interface Page extends PageLanes {
  next: Position;
  rows: readonly StreamRecord[];
  unread?: readonly StreamOrigin[];
  passed?: readonly StreamOrigin[];
  bytesOf?: ReadonlyMap<unknown, number>;
  rejected?: {
    snapshot: string;
    offsets: readonly number[];
    reasons: readonly RejectReason[];
  };
  span?: PageSpan;
  decision?: PageDecision;
}
export interface FoldProbe {
  read: (bytes: number, ms: number) => void;
  window: (rows: number, ms: number) => void;
  commit: (outcome: {
    page: Page;
    expected: Position | null;
    committed: boolean;
    commitStartMs: number;
    committedMs: number;
  }) => void;
}

export const refused = (message: string) =>
  Result.fail(new LakeTableError({ message }));

export const number = (value: bigint | number) => {
  if (typeof value !== "number" && typeof value !== "bigint") {
    return refused("Missing Iceberg count");
  }
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0
    ? Result.succeed(size)
    : refused("Unsafe Iceberg count");
};

const scalar = (value: unknown) =>
  typeof value === "bigint" ? number(value) : Result.succeed(value);
const time = (value: unknown) =>
  value instanceof Date ? value.toISOString() : value;
const plain = (row: Record<string, unknown>) =>
  Result.gen(function* () {
    return {
      ...row,
      project_id: yield* scalar(row["project_id"]),
      request_index: yield* scalar(row["request_index"]),
      timestamp: time(row["timestamp"]),
      received_at: time(row["received_at"]),
    };
  });
export const isReceivedBy = (receivedAt: unknown, through: number) =>
  !(Date.parse(String(time(receivedAt))) > through);
export const originIn = (row: Record<string, unknown>) =>
  Result.map(plain(row), originOf);
export const fromParquet = (row: Record<string, unknown>) =>
  Result.flatMap(plain(row), decodeStreamRecord);

type Decoded =
  | { row: StreamRecord }
  | { reason: RejectReason; hint?: StreamRecord };
const decodeRow = (
  item: Record<string, unknown>,
): Result.Result<Decoded, LakeTableError> => {
  const decoded = fromParquet(item);
  if (Result.isFailure(decoded)) {
    return decoded.failure instanceof LakeTableError
      ? Result.fail(decoded.failure)
      : Result.succeed({ reason: "stream_record" });
  }
  const row = decoded.success;
  if (row.kind !== "recording" || row.properties === REPLAY_CLEANUP) {
    return Result.succeed({ row });
  }
  return Result.succeed(
    Result.isSuccess(attempt(() => scopedRecordingInfo(row), invalidInfo))
      ? { row }
      : {
          reason: "recording_info",
          hint: { ...row, properties: REPLAY_CLEANUP },
        },
  );
};

export const decodePage = (
  raw: readonly Record<string, unknown>[],
  next: Position,
  snapshot: string,
  firstOffset: number,
  {
    end = firstOffset + raw.length,
    offsets,
    ...closed
  }: Pick<PageSpan, "file" | "bytes" | "reason"> & {
    readonly end?: number;
    readonly offsets?: readonly number[];
  } = {
    file: null,
    bytes: 0,
    reason: "file-end",
  },
): Result.Result<Page, LakeTableError> =>
  Result.gen(function* () {
    const rows: StreamRecord[] = [];
    const rejected: number[] = [];
    const reasons: RejectReason[] = [];
    const unread: StreamOrigin[] = [];
    for (const [index, item] of raw.entries()) {
      if (
        STREAM_FIELDS.some(
          (field) => field.required && !Object.hasOwn(item, field.name),
        )
      ) {
        return yield* refused("Missing required Basin column");
      }
      const decoded = yield* decodeRow(item);
      if ("row" in decoded) {
        rows.push(decoded.row);
      } else {
        rejected.push(offsets?.[index] ?? firstOffset + index);
        reasons.push(decoded.reason);
        const origin = originOf(yield* plain(item));
        if (decoded.hint) {
          rows.push(decoded.hint);
        } else if (origin !== undefined) {
          unread.push(origin);
        }
      }
    }
    const span = {
      snapshot,
      start: firstOffset,
      end,
      ...closed,
    };
    return rejected.length === 0
      ? { next, rows, span }
      : {
          next,
          rows,
          unread,
          rejected: { snapshot, offsets: rejected, reasons },
          span,
        };
  });

const PAGE_CAPS = {
  rows: 2048,
  bytes: 4 * 1024 * 1024,
  identities: 128,
  projects: 64,
} as const;
export const PAGE_BYTES = PAGE_CAPS.bytes;
const identityEvents = new Set([
  "$identify",
  "$create_alias",
  "$merge_dangerously",
]);
export const MAX_IDENTITIES = PAGE_CAPS.identities;
export const MAX_PROJECTS = PAGE_CAPS.projects;
export const PAGE_ROWS = PAGE_CAPS.rows;
const charge = (row: Record<string, unknown>) => {
  let bytes = 0;
  for (const value of Object.values(row)) {
    bytes += 16;
    if (typeof value === "string") {
      bytes += 3 * value.length;
    } else if (
      value !== null &&
      typeof value === "object" &&
      !(value instanceof Date)
    ) {
      return Result.succeed(PAGE_BYTES);
    }
  }
  if (bytes > PAGE_BYTES) {
    return refused("Basin row exceeds projection budget");
  }
  return Result.succeed(bytes);
};

export const pageBuffer = (pageLimit: number) => {
  let rows: Record<string, unknown>[] = [];
  let bytes = 0;
  let identities = 0;
  const projects = new Set<unknown>();
  let bytesOf = new Map<unknown, number>();
  let weight = 0;
  let identity = false;
  return {
    size: () => rows.length,
    blocks: (row: Record<string, unknown>) =>
      Result.map(charge(row), (charged): FlushReason | null => {
        weight = charged;
        const event = row["event"];
        identity = typeof event === "string" && identityEvents.has(event);
        if (bytes + weight > PAGE_BYTES) {
          return "bytes";
        }
        if (identity && identities === MAX_IDENTITIES) {
          return "identities";
        }
        const project = row["project_id"];
        if (projects.size === MAX_PROJECTS && !projects.has(project)) {
          return "projects";
        }
        return null;
      }),
    push: (row: Record<string, unknown>): FlushReason | null => {
      rows.push(row);
      bytes += weight;
      if (identity) {
        identities++;
      }
      const project = row["project_id"];
      projects.add(project);
      bytesOf.set(project, (bytesOf.get(project) ?? 0) + weight);
      if (rows.length === pageLimit) {
        return "rows";
      }
      return bytes === PAGE_BYTES ? "bytes" : null;
    },
    pass: (row: Record<string, unknown>) => {
      const project = row["project_id"];
      const passed = Result.getOrElse(charge(row), () => PAGE_BYTES);
      bytesOf.set(project, (bytesOf.get(project) ?? 0) + passed);
    },
    take: () => {
      const taken = { rows, bytes, bytesOf };
      rows = [];
      bytes = 0;
      identities = 0;
      projects.clear();
      bytesOf = new Map();
      return taken;
    },
  };
};
