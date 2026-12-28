import { Data, Effect } from "effect";

import type { Pointer } from "../../identity-log/identity-builds.ts";
import { IdentityCandidates } from "../../identity-log/identity-candidates.ts";
import type { Candidate } from "../../identity-log/identity-candidates.ts";
import { IdentityLog } from "../../identity-log/identity-log.ts";
import type { IdentityBuild } from "../../identity-log/identity-log.ts";
import { newUuid } from "../lib/ids.ts";
import type { BuildWriter, IdentityBuildRow } from "./identity-build.ts";
import {
  BUILD_CHUNK_ROWS,
  IdentityBuildFailed,
  STATE_PAGE,
  aliasRows,
  sentinelRow,
} from "./identity-build.ts";
import type { LakeSeqQuery } from "./identity-log.ts";
import { aliasStates } from "./identity-log.ts";
import type { PublishOptions } from "./identity-publisher-pointer.ts";
import {
  LEASE_MAX_MS,
  LEASE_MS,
  WORKER_MS,
  compactionNeed,
} from "./identity-publisher-pointer.ts";

const readCandidate = (projectId: number) =>
  Effect.flatMap(IdentityCandidates, (candidates) =>
    candidates.read(projectId),
  );

export type CompactResult =
  | {
      readonly kind:
        | "idle"
        | "busy"
        | "waiting"
        | "lost"
        | "abandoned"
        | "gone";
    }
  | {
      readonly kind: "promoted";
      readonly build: IdentityBuild;
      readonly published: number;
      readonly losses: number;
    };

export const abandonCandidate = (projectId: number, buildId: string) =>
  Effect.flatMap(IdentityCandidates, (candidates) =>
    candidates.abandon({ projectId, buildId }),
  );

export interface CompactContext {
  readonly projectId: number;
  readonly writer: BuildWriter;
  readonly lake: LakeSeqQuery;
  readonly options: PublishOptions;
  readonly worker: string;
}

export const takeLease = (projectId: number, buildId: string) =>
  Effect.flatMap(IdentityCandidates, (candidates) =>
    candidates.takeLease(
      { projectId, buildId },
      { ms: LEASE_MS, maxMs: LEASE_MAX_MS },
    ),
  );

class ClaimLost extends Data.TaggedError("ClaimLost")<{
  readonly message: string;
}> {
  public override readonly name = "Error";
}

export const writeBase = (
  { projectId, writer, options, worker }: CompactContext,
  candidate: Candidate,
) =>
  Effect.gen(function* base() {
    const { buildId, capture } = candidate;
    const log = yield* IdentityLog;
    const candidates = yield* IdentityCandidates;
    const key = { projectId, buildId, worker };
    const chunkRows = options.chunkRows ?? BUILD_CHUNK_ROWS;
    let chunk: IdentityBuildRow[] = [];
    let rows = candidate.baseRows;
    let checksum = candidate.baseChecksum;
    let aliases = candidate.pendingAliases;
    const after = candidate.resumeAfter ?? "";
    if (candidate.resumeAfter !== null) {
      if (!(yield* candidates.resumeBase(key, after))) {
        return yield* new IdentityBuildFailed({
          cause: new ClaimLost({ message: buildId }),
        });
      }
    }
    const page = yield* log.capturedIds(
      projectId,
      capture,
      after,
      STATE_PAGE + 1,
    );
    const batch = page.slice(0, STATE_PAGE);
    const states = yield* aliasStates(projectId, batch);
    for (const state of states) {
      const own = aliasRows(projectId, buildId, 0, state, false);
      aliases += own.length > 0 ? 1 : 0;
      for (const row of own) {
        chunk.push(row);
        rows += 1;
        checksum += row.checksum;
      }
    }
    while (chunk.length >= chunkRows) {
      yield* writer.append(chunk.slice(0, chunkRows));
      chunk = chunk.slice(chunkRows);
      if (!(yield* candidates.takeWorker(key, options.workerMs ?? WORKER_MS))) {
        return yield* new IdentityBuildFailed({
          cause: new ClaimLost({ message: buildId }),
        });
      }
    }
    const last = batch.at(-1);
    if (page.length > STATE_PAGE && last !== undefined) {
      if (chunk.length > 0) {
        yield* writer.append(chunk);
      }
      if (
        !(yield* candidates.saveBase(key, last, { rows, checksum, aliases }))
      ) {
        return yield* new IdentityBuildFailed({
          cause: new ClaimLost({ message: buildId }),
        });
      }
      return null;
    }
    const sentinel = sentinelRow(projectId, buildId, 0);
    chunk.push(sentinel);
    yield* writer.append(chunk);
    return { rows: rows + 1, checksum: checksum + sentinel.checksum, aliases };
  });

export const acquire = (
  context: CompactContext,
  pointer: Pointer,
  restarted: boolean,
) =>
  Effect.gen(function* acquireCandidate() {
    const { projectId, options, worker } = context;
    const candidates = yield* IdentityCandidates;
    const workerMs = options.workerMs ?? WORKER_MS;
    const candidate = yield* readCandidate(projectId);
    if (candidate === undefined) {
      if ((yield* compactionNeed(projectId, pointer, options)) === undefined) {
        const idle: CompactResult = { kind: "idle" };
        return idle;
      }
      if (
        !(yield* candidates.start(
          { projectId, buildId: yield* newUuid, worker },
          workerMs,
        ))
      ) {
        const busy: CompactResult = { kind: "busy" };
        return busy;
      }
      const claimed = yield* readCandidate(projectId);
      const busy: CompactResult = { kind: "busy" };
      return claimed?.worker === worker ? claimed : busy;
    }
    if (
      !(yield* candidates.takeWorker(
        { projectId, buildId: candidate.buildId, worker },
        workerMs,
      ))
    ) {
      const busy: CompactResult = { kind: "busy" };
      return busy;
    }
    const fresh = yield* readCandidate(projectId);
    if (
      fresh === undefined ||
      fresh.worker !== worker ||
      fresh.buildId !== candidate.buildId
    ) {
      const busy: CompactResult = { kind: "busy" };
      return busy;
    }
    if (fresh.stage === "writing" && fresh.resumeAfter === null) {
      yield* abandonCandidate(projectId, candidate.buildId);
      const next: CompactResult | "restart" = restarted
        ? { kind: "abandoned" }
        : "restart";
      return next;
    }
    return fresh;
  });
