import { Effect } from "effect";
import type { SecureRandom } from "effect/crypto";

import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import type { Pointer } from "../../identity-log/identity-builds.ts";
import { IdentityCandidates } from "../../identity-log/identity-candidates.ts";
import type { Candidate } from "../../identity-log/identity-candidates.ts";
import type { IdentityLog } from "../../identity-log/identity-log.ts";
import { newUuid } from "../lib/ids.ts";
import type { BuildWriter } from "./identity-build.ts";
import {
  buildProbe,
  PENDING_TIMEOUT_MS,
  probeMatches,
} from "./identity-build.ts";
import type { LakeSeqQuery } from "./identity-log.ts";
import type {
  CompactContext,
  CompactResult,
} from "./identity-publisher-candidate.ts";
import {
  abandonCandidate,
  acquire,
  takeLease,
  writeBase,
} from "./identity-publisher-candidate.ts";
import type { PublishOptions } from "./identity-publisher-pointer.ts";
import {
  CATCHUPS_BEFORE_LEASE,
  LEASE_AFTER_LOSSES,
  MAX_STEPS,
  SWAP_ROUNDS,
  readPointer,
  verified,
  writeChanged,
} from "./identity-publisher-pointer.ts";

type PublisherStore =
  | IdentityBuilds
  | IdentityCandidates
  | IdentityLog
  | SecureRandom.SecureRandom;

type Step = CompactResult | "next" | "wrote";

const baseStep = (context: CompactContext, candidate: Candidate) =>
  Effect.gen(function* baseWrite() {
    const { projectId, worker } = context;
    const { buildId } = candidate;
    const base = yield* writeBase(context, candidate);
    if (base === null) {
      const waiting: Step = { kind: "waiting" };
      return waiting;
    }
    const candidates = yield* IdentityCandidates;
    const recorded = yield* candidates.recordBase(
      { projectId, buildId, worker },
      base,
    );
    const step: Step = recorded ? "wrote" : { kind: "busy" };
    return step;
  });

const verifyStep = (
  context: CompactContext,
  candidate: Candidate,
  wrote: boolean,
) =>
  Effect.gen(function* verifyPending() {
    const { projectId, lake, options } = context;
    const { buildId } = candidate;
    const candidates = yield* IdentityCandidates;
    const isBase = candidate.stage === "base";
    const pin = isBase
      ? {
          id: buildId,
          batch: 0,
          rows: candidate.baseRows,
          checksum: candidate.baseChecksum,
        }
      : {
          id: buildId,
          batch: candidate.pendingBatch,
          rows: candidate.rows + candidate.pendingRows,
          checksum: candidate.checksum + candidate.pendingChecksum,
        };
    if (yield* verified(projectId, lake, pin, candidate.pendingAliases)) {
      yield* isBase
        ? candidates.baseVerified({ projectId, buildId })
        : candidates.catchupVerified(
            { projectId, buildId },
            candidate.pendingBatch,
          );
      const next: Step = "next";
      return next;
    }
    if (
      wrote ||
      candidate.pendingAgeMs < (options.pendingTimeoutMs ?? PENDING_TIMEOUT_MS)
    ) {
      const waiting: Step = { kind: "waiting" };
      return waiting;
    }
    yield* abandonCandidate(projectId, buildId);
    const abandoned: Step = { kind: "abandoned" };
    return abandoned;
  });

const catchupStep = (context: CompactContext, candidate: Candidate) =>
  Effect.gen(function* catchup() {
    const { projectId, writer, options, worker } = context;
    const { buildId } = candidate;
    const candidates = yield* IdentityCandidates;
    const next = candidate.batch + 1;
    if (
      !(yield* candidates.claimCatchup({ projectId, buildId, worker }, next))
    ) {
      const busy: Step = { kind: "busy" };
      return busy;
    }
    const { aliases, covered, files, totals } = yield* writeChanged(
      projectId,
      writer,
      { id: buildId, batch: next, after: candidate.covered },
      options,
    );
    yield* candidates.recordCatchup(
      { projectId, buildId },
      { batch: next, aliases, covered, files, ...totals },
    );
    const wrote: Step = "wrote";
    return wrote;
  });

const candidateStep = (
  context: CompactContext,
  candidate: Candidate,
  pointer: Pointer,
  wrote: boolean,
) =>
  Effect.gen(function* round() {
    const { projectId, lake, worker } = context;
    const { buildId } = candidate;
    const candidates = yield* IdentityCandidates;
    if (
      candidate.losses >= LEASE_AFTER_LOSSES ||
      candidate.batch >= CATCHUPS_BEFORE_LEASE ||
      candidate.leaseTaken
    ) {
      yield* takeLease(projectId, buildId);
    }
    if (candidate.stage === "writing") {
      return yield* baseStep(context, candidate);
    }
    if (candidate.stage === "base" || candidate.pendingBatch > 0) {
      return yield* verifyStep(context, candidate, wrote);
    }
    if (candidate.claimed !== candidate.batch) {
      yield* abandonCandidate(projectId, buildId);
      const abandoned: Step = { kind: "abandoned" };
      return abandoned;
    }
    if (
      candidate.covered <
        Math.max(pointer.published, candidate.catchupTarget) ||
      (candidate.batch === 0 && pointer.head > candidate.capture)
    ) {
      return yield* catchupStep(context, candidate);
    }
    if (pointer.pending !== undefined) {
      yield* takeLease(projectId, buildId);
      const waiting: Step = { kind: "waiting" };
      return waiting;
    }
    if ((yield* IdentityBuilds).lakeCheck !== undefined) {
      const pin = { ...candidate, id: buildId };
      const totals = yield* lake((table) => buildProbe(table, projectId, pin));
      if (totals.length !== 1) {
        const waiting: Step = { kind: "waiting" };
        return waiting;
      }
      if (!probeMatches(pin, totals)) {
        yield* abandonCandidate(projectId, buildId);
        const abandoned: Step = { kind: "abandoned" };
        return abandoned;
      }
    }
    const swapped = yield* candidates.swap(
      { projectId, buildId, worker },
      pointer,
    );
    if (swapped !== undefined) {
      const promoted: Step = {
        kind: "promoted",
        build: {
          id: buildId,
          batch: candidate.batch,
          rows: candidate.rows,
          checksum: candidate.checksum,
          base: {
            rows: candidate.baseRows,
            checksum: candidate.baseChecksum,
          },
        },
        published: swapped,
        losses: candidate.losses,
      };
      return promoted;
    }
    yield* candidates.countLoss({ projectId, buildId });
    if (candidate.losses + 1 >= LEASE_AFTER_LOSSES) {
      yield* takeLease(projectId, buildId);
    }
    const lost: Step = { kind: "lost" };
    return lost;
  });

const compactSteps = (
  context: CompactContext,
): Effect.Effect<CompactResult, unknown, PublisherStore> =>
  Effect.gen(function* compactLoop() {
    let rounds = 0;
    let restarted = false;
    let wrote = false;
    let steps = 0;
    for (;;) {
      steps += 1;
      if (steps > MAX_STEPS) {
        return { kind: "lost" };
      }
      const pointer = yield* readPointer(context.projectId);
      if (pointer === undefined) {
        return { kind: "gone" };
      }
      const acquired = yield* acquire(context, pointer, restarted);
      if (acquired === "restart") {
        restarted = true;
        continue;
      }
      if ("kind" in acquired) {
        return acquired;
      }
      const step = yield* candidateStep(context, acquired, pointer, wrote);
      if (step === "wrote") {
        wrote = true;
      } else if (step !== "next" && step.kind !== "lost") {
        return step;
      } else if (step !== "next") {
        rounds += 1;
        if (rounds >= SWAP_ROUNDS) {
          return step;
        }
      }
    }
  });

export const compactIdentityBuild = (
  projectId: number,
  writer: BuildWriter,
  lake: LakeSeqQuery,
  options: PublishOptions = {},
): Effect.Effect<CompactResult, unknown, PublisherStore> =>
  Effect.gen(function* compact() {
    const candidates = yield* IdentityCandidates;
    const worker = options.worker ?? (yield* newUuid);
    return yield* compactSteps({
      projectId,
      writer,
      lake,
      options,
      worker,
    }).pipe(
      Effect.onExit(() =>
        candidates
          .endWorker(projectId, worker)
          .pipe(Effect.interruptible, Effect.timeout("5 seconds")),
      ),
    );
  });
