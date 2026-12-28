import { Effect, Exit } from "effect";

import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import type {
  IdentityFailure,
  Pending,
  Pointer,
} from "../../identity-log/identity-builds.ts";
import type { BuildWriter } from "./identity-build.ts";
import { PENDING_TIMEOUT_MS } from "./identity-build.ts";
import { failureText } from "./identity-failures.ts";
import type { LakeSeqQuery } from "./identity-log.ts";
import type { CompactResult } from "./identity-publisher-candidate.ts";
import { compactIdentityBuild } from "./identity-publisher-compact.ts";
import { collectIdentityBuilds } from "./identity-publisher-gc.ts";
import { forgetMissingBuilds } from "./identity-publisher-missing.ts";
import type {
  PublishOptions,
  PublishResult,
} from "./identity-publisher-pointer.ts";
import {
  SOFT,
  compactionNeed,
  verified,
  writeChanged,
} from "./identity-publisher-pointer.ts";

export type { PublishOptions } from "./identity-publisher-pointer.ts";
export { compactIdentityBuild } from "./identity-publisher-compact.ts";
export { collectIdentityBuilds } from "./identity-publisher-gc.ts";

const promote = (projectId: number, pending: Pending) =>
  Effect.gen(function* swap() {
    const swapped = yield* (yield* IdentityBuilds).promote(projectId, pending);
    const result: PublishResult = swapped
      ? {
          kind: "published",
          build: {
            id: pending.id,
            batch: pending.batch,
            rows: pending.rows,
            checksum: pending.checksum,
          },
          published: pending.published,
        }
      : { kind: "raced" };
    return result;
  });

const writeClaimed = (
  projectId: number,
  writer: BuildWriter,
  pointer: Pointer & { readonly buildId: string },
  options: PublishOptions,
) =>
  Effect.gen(function* claimedBatch() {
    const next = pointer.batch + 1;
    const { aliases, covered, files, totals } = yield* writeChanged(
      projectId,
      writer,
      { id: pointer.buildId, batch: next, after: pointer.published },
      options,
    );
    return {
      id: pointer.buildId,
      batch: next,
      rows: pointer.rows + totals.rows,
      checksum: pointer.checksum + totals.checksum,
      aliases,
      published: covered,
      files,
      bytes: totals.bytes,
    };
  });

const writeBatch = (
  projectId: number,
  writer: BuildWriter,
  pointer: Pointer & { readonly buildId: string },
  options: PublishOptions,
) =>
  Effect.gen(function* batch() {
    return (yield* (yield* IdentityBuilds).claimBatch(projectId, pointer))
      ? yield* writeClaimed(projectId, writer, pointer, options)
      : undefined;
  });

const SETTLED = {
  waiting: "pending",
  abandoned: "abandoned",
  idle: "current",
  busy: "raced",
  lost: "raced",
  gone: "raced",
} as const;

const fromCompaction = (result: CompactResult): PublishResult =>
  result.kind === "promoted"
    ? { kind: "published", build: result.build, published: result.published }
    : { kind: SETTLED[result.kind] };

export const publishIdentityBuild = (
  projectId: number,
  writer: BuildWriter,
  lake: LakeSeqQuery,
  options: PublishOptions = {},
) =>
  Effect.gen(function* publish() {
    const builds = yield* IdentityBuilds;
    const pointer = yield* builds.pointer(projectId);
    if (pointer === undefined) {
      const none: PublishResult = { kind: "current" };
      return none;
    }
    const { pending } = pointer;
    if (pending !== undefined) {
      if (yield* verified(projectId, lake, pending, pending.aliases)) {
        return yield* promote(projectId, pending);
      }
      if (pending.ageMs < (options.pendingTimeoutMs ?? PENDING_TIMEOUT_MS)) {
        const waiting: PublishResult = { kind: "pending" };
        return waiting;
      }
      yield* builds.dropPending(projectId, pending);
      const abandoned: PublishResult = { kind: "abandoned" };
      return abandoned;
    }
    if ((yield* compactionNeed(projectId, pointer, options)) === "forced") {
      return fromCompaction(
        yield* compactIdentityBuild(projectId, writer, lake, options),
      );
    }
    if (
      pointer.head <= pointer.published ||
      pointer.buildId === null ||
      pointer.leased
    ) {
      const current: PublishResult = { kind: "current" };
      return current;
    }
    const written = yield* writeBatch(
      projectId,
      writer,
      { ...pointer, buildId: pointer.buildId },
      options,
    );
    if (written === undefined) {
      const raced: PublishResult = { kind: "raced" };
      return raced;
    }
    if (!(yield* builds.recordPending(projectId, pointer, written))) {
      const raced: PublishResult = { kind: "raced" };
      return raced;
    }
    const fresh: Pending = { ...written, ageMs: 0 };
    if (yield* verified(projectId, lake, fresh, fresh.aliases)) {
      return yield* promote(projectId, fresh);
    }
    const waiting: PublishResult = { kind: "pending" };
    return waiting;
  });

type Deferred = IdentityFailure & {
  readonly kind: "deferred";
  readonly projectId: number;
};

const PROJECT_TIMEOUT_MS = 30_000;

const runProject = <Value, Failure, Requirements>(
  projectId: number,
  task: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      task.pipe(Effect.timeout(PROJECT_TIMEOUT_MS)),
    );
    if (Exit.isSuccess(result)) {
      return result.value;
    }
    const error = failureText(result.cause);
    yield* Effect.logWarning("Identity work deferred until the next run", {
      projectId,
      error,
    });
    return { kind: "deferred" as const, projectId, error };
  });

export const publishIdentityBuilds = (
  writer: BuildWriter,
  lake: LakeSeqQuery,
  projects = 50,
  options: PublishOptions = {},
) =>
  Effect.gen(function* publish() {
    const behind = yield* (yield* IdentityBuilds).behind(projects);
    const results: (PublishResult | Deferred)[] = [];
    for (const id of behind) {
      results.push(
        yield* runProject(id, publishIdentityBuild(id, writer, lake, options)),
      );
    }
    return results;
  });

export const compactIdentityBuilds = (
  writer: BuildWriter,
  lake: LakeSeqQuery,
  projects = 4,
  options: PublishOptions = {},
) =>
  Effect.gen(function* compactAll() {
    const due = yield* (yield* IdentityBuilds).compactable(
      options.soft ?? SOFT,
      projects,
    );
    const results: {
      projectId: number;
      result: CompactResult | Deferred;
    }[] = [];
    for (const id of due) {
      results.push({
        projectId: id,
        result: yield* runProject(
          id,
          compactIdentityBuild(id, writer, lake, options),
        ),
      });
    }
    return results;
  });

export const runIdentityPublisher = (
  writer: BuildWriter,
  lake: LakeSeqQuery,
  at: Date,
  options: PublishOptions & {
    readonly graceMs?: number;
    readonly recheckMs?: number;
  } = {},
) =>
  Effect.gen(function* run() {
    const published = yield* publishIdentityBuilds(writer, lake, 50, options);
    const compacted = yield* compactIdentityBuilds(writer, lake, 4, options);
    yield* forgetMissingBuilds(lake, at, options.recheckMs);
    const collected = yield* collectIdentityBuilds(writer, options);
    return { published, compacted, collected };
  });
