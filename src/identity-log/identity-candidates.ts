import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import type { Pointer } from "./identity-builds.ts";

export const Candidate = Schema.Struct({
  buildId: Schema.String,
  capture: Schema.Finite,
  resumeAfter: Schema.NullOr(Schema.String),
  catchupTarget: Schema.Finite,
  stage: Schema.Literals(["writing", "base", "catchup"]),
  baseRows: Schema.Finite,
  baseChecksum: Schema.Finite,
  batch: Schema.Finite,
  claimed: Schema.Finite,
  rows: Schema.Finite,
  checksum: Schema.Finite,
  covered: Schema.Finite,
  deltaFiles: Schema.Finite,
  deltaBytes: Schema.Finite,
  pendingBatch: Schema.Finite,
  pendingRows: Schema.Finite,
  pendingChecksum: Schema.Finite,
  pendingAliases: Schema.Finite,
  pendingCovered: Schema.Finite,
  pendingFiles: Schema.Finite,
  pendingBytes: Schema.Finite,
  pendingAgeMs: Schema.Finite,
  losses: Schema.Finite,
  worker: Schema.NullOr(Schema.String),
  workerLive: Schema.Boolean,
  leased: Schema.Boolean,
  leaseTaken: Schema.Boolean,
});
export type Candidate = typeof Candidate.Type;

export interface CandidateKey {
  readonly projectId: number;
  readonly buildId: string;
}

export interface WorkerKey extends CandidateKey {
  readonly worker: string;
}

export interface BaseTotals {
  readonly rows: number;
  readonly checksum: number;
  readonly aliases: number;
}

export interface CatchupBatch extends BaseTotals {
  readonly batch: number;
  readonly covered: number;
  readonly files: number;
  readonly bytes: number;
}

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class IdentityCandidates extends Context.Service<
  IdentityCandidates,
  {
    readonly read: (projectId: number) => Answer<Candidate | undefined>;
    readonly start: (key: WorkerKey, workerMs: number) => Answer<boolean>;
    readonly takeWorker: (key: WorkerKey, workerMs: number) => Answer<boolean>;
    readonly endWorker: (projectId: number, worker: string) => Answer<void>;
    readonly takeLease: (
      key: CandidateKey,
      lease: { readonly ms: number; readonly maxMs: number },
    ) => Answer<void>;
    readonly abandon: (key: CandidateKey) => Answer<void>;
    readonly resumeBase: (key: WorkerKey, after: string) => Answer<boolean>;
    readonly saveBase: (
      key: WorkerKey,
      after: string,
      totals: BaseTotals,
    ) => Answer<boolean>;
    readonly recordBase: (
      key: WorkerKey,
      totals: BaseTotals,
    ) => Answer<boolean>;
    readonly baseVerified: (key: CandidateKey) => Answer<void>;
    readonly claimCatchup: (key: WorkerKey, batch: number) => Answer<boolean>;
    readonly recordCatchup: (
      key: CandidateKey,
      written: CatchupBatch,
    ) => Answer<void>;
    readonly catchupVerified: (
      key: CandidateKey,
      pendingBatch: number,
    ) => Answer<void>;
    readonly swap: (
      key: WorkerKey,
      pointer: Pointer,
    ) => Answer<number | undefined>;
    readonly countLoss: (key: CandidateKey) => Answer<void>;
  }
>()("openhawk/IdentityCandidates") {}
