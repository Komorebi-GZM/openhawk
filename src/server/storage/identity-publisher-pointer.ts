import { Effect } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import type {
  DeltaThresholds,
  Pointer,
} from "../../identity-log/identity-builds.ts";
import { IdentityLog } from "../../identity-log/identity-log.ts";
import type { IdentityBuild } from "../../identity-log/identity-log.ts";
import type { BuildWriter, IdentityBuildRow } from "./identity-build.ts";
import {
  BATCH_LIMIT,
  BUILD_CHUNK_ROWS,
  MAX_BATCHES,
  aliasRows,
  buildProbe,
  probeMatches,
  rowBytes,
  sentinelRow,
} from "./identity-build.ts";
import type { LakeSeqQuery } from "./identity-log.ts";
import { aliasStates } from "./identity-log.ts";

export const SOFT: DeltaThresholds = {
  rows: 50_000,
  bytes: 32 * 1024 * 1024,
  files: 64,
  ageMs: 24 * 60 * 60 * 1000,
};
const HARD: DeltaThresholds = {
  rows: 250_000,
  bytes: 128 * 1024 * 1024,
  files: 256,
};
export const LEASE_AFTER_LOSSES = 3;
export const LEASE_MS = 3 * 60 * 1000;
export const LEASE_MAX_MS = 15 * 60 * 1000;
export const WORKER_MS = 10 * 60 * 1000;
export const SWAP_ROUNDS = 8;
export const MAX_STEPS = 32;
export const CATCHUPS_BEFORE_LEASE = 4;

export type PublishResult =
  | { readonly kind: "current" | "raced" | "pending" | "abandoned" }
  | {
      readonly kind: "published";
      readonly build: IdentityBuild;
      readonly published: number;
    };

export interface PublishOptions {
  readonly chunkRows?: number;
  readonly batchLimit?: number;
  readonly maxBatches?: number;
  readonly soft?: DeltaThresholds;
  readonly hard?: DeltaThresholds;
  readonly pendingTimeoutMs?: number;
  readonly worker?: string;
  readonly workerMs?: number;
}

export const readPointer = (projectId: number) =>
  Effect.flatMap(IdentityBuilds, (builds) => builds.pointer(projectId));

export const deltaOf = (pointer: Pointer) => ({
  rows: pointer.batch === 0 ? 0 : pointer.rows - pointer.baseRows,
  bytes: pointer.deltaBytes,
  files: Math.max(pointer.deltaFiles, pointer.batch),
  ageMs: pointer.baseAgeMs,
});

const over = (pointer: Pointer, limits: DeltaThresholds) => {
  const delta = deltaOf(pointer);
  return (
    delta.rows >= limits.rows ||
    delta.bytes >= limits.bytes ||
    delta.files >= limits.files ||
    (limits.ageMs !== undefined &&
      delta.ageMs !== null &&
      delta.ageMs >= limits.ageMs)
  );
};

const needOf = (
  pointer: Pointer,
  backlog: boolean,
  options: PublishOptions,
): "forced" | "soft" | undefined => {
  const behind = pointer.head > pointer.published;
  if (pointer.buildId === null) {
    return behind ? "forced" : undefined;
  }
  if (
    over(pointer, options.hard ?? HARD) ||
    (behind &&
      (backlog ||
        pointer.claimed !== pointer.batch ||
        pointer.batch >= (options.maxBatches ?? MAX_BATCHES)))
  ) {
    return "forced";
  }
  return pointer.batch > 0 && over(pointer, options.soft ?? SOFT)
    ? "soft"
    : undefined;
};

export const compactionNeed = (
  projectId: number,
  pointer: Pointer,
  options: PublishOptions,
) =>
  Effect.gen(function* need() {
    const backlog =
      pointer.head > pointer.published &&
      (yield* (yield* IdentityLog).pageEnd(
        projectId,
        pointer.published,
        (options.batchLimit ?? BATCH_LIMIT) + 1,
      )) !== undefined;
    return needOf(pointer, backlog, options);
  });

export const verified = (
  projectId: number,
  lake: LakeSeqQuery,
  pin: { id: string; batch: number; rows: number; checksum: number },
  aliases: number,
) =>
  Effect.gen(function* check() {
    const totals = yield* lake((builds) => buildProbe(builds, projectId, pin));
    if (!probeMatches(pin, totals)) {
      return false;
    }
    const [batch] = yield* lake(
      (builds) =>
        `SELECT count(DISTINCT distinct_id) AS aliases FROM ${builds} WHERE project_id = ${projectId} AND build_id = ${sqlString(pin.id)} AND batch = ${pin.batch}`,
    );
    return Number(batch?.["aliases"]) === aliases;
  });

const writeChunks = (
  writer: BuildWriter,
  rows: readonly IdentityBuildRow[],
  chunkRows: number,
) =>
  Effect.gen(function* chunks() {
    let files = 0;
    for (let start = 0; start < rows.length; start += chunkRows) {
      yield* writer.append(rows.slice(start, start + chunkRows));
      files += 1;
    }
    return files;
  });

export const changedRows = (
  projectId: number,
  buildId: string,
  batch: number,
  after: number,
  batchLimit: number = BATCH_LIMIT,
) =>
  Effect.gen(function* changedSince() {
    const log = yield* IdentityLog;
    const limit = Math.max(1, Math.floor(batchLimit));
    const read = yield* log.changesAfter(projectId, after, limit + 1);
    let changed = read;
    const overflow = read[limit];
    if (overflow !== undefined) {
      changed = read.slice(0, limit);
      if (changed.at(-1)?.seq === overflow.seq) {
        changed = changed.filter((row) => row.seq !== overflow.seq);
      }
      if (changed.length === 0) {
        changed = yield* log.changesAt(projectId, overflow.seq);
      }
    }
    const states = yield* aliasStates(
      projectId,
      changed.map((row) => row.distinctId),
    );
    const own = states.map((state) =>
      aliasRows(projectId, buildId, batch, state, true),
    );
    const rows = [...own.flat(), sentinelRow(projectId, buildId, batch)];
    return {
      rows,
      aliases: own.filter((group) => group.length > 0).length,
      covered: changed.at(-1)?.seq ?? after,
    };
  });

const totalsOf = (rows: readonly IdentityBuildRow[]) => ({
  rows: rows.length,
  checksum: rows.reduce((sum, row) => sum + row.checksum, 0),
  bytes: rows.reduce((sum, row) => sum + rowBytes(row), 0),
});

export const writeChanged = (
  projectId: number,
  writer: BuildWriter,
  build: {
    readonly id: string;
    readonly batch: number;
    readonly after: number;
  },
  options: PublishOptions,
) =>
  Effect.gen(function* written() {
    const changed = yield* changedRows(
      projectId,
      build.id,
      build.batch,
      build.after,
      options.batchLimit,
    );
    const files = yield* writeChunks(
      writer,
      changed.rows,
      options.chunkRows ?? BUILD_CHUNK_ROWS,
    );
    return {
      aliases: changed.aliases,
      covered: changed.covered,
      files,
      totals: totalsOf(changed.rows),
    };
  });
