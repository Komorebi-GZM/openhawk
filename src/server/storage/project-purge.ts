import { Cause, Effect, Clock } from "effect";

import { isConstraintError } from "../../db/failure.ts";
import { Fold } from "../../fold/fold.ts";
import {
  objectKeysOf,
  PROJECT_TABLES,
  Purge,
  WAITS_FOR_UPDATE,
} from "../../purge/purge.ts";
import { BlobBudget, withBlobBudget } from "./blobs.ts";
import type {
  BuildWriter,
  IdentityBuildFailed,
} from "./identity-build-rows.ts";
import { collectIdentityBuilds } from "./identity-publisher-gc.ts";
import { WORKER_MS } from "./identity-publisher-pointer.ts";
import { ERASURE_LANDING_MS, WORKER_SUBREQUESTS } from "./replay-erasures.ts";
import { ReplayStore } from "./replay-store.ts";
import { SymbolStore } from "./symbol-store.ts";

interface PurgeLimits {
  readonly rowsPerBatch: number;
  readonly batchesPerRun: number;
  readonly identityGraceMs?: number;
}

export type IdentityWriter = Effect.Effect<BuildWriter, IdentityBuildFailed>;

const IDENTITY_COLLECT_LIMIT = 1000;

const PURGE_LIMITS: PurgeLimits = {
  rowsPerBatch: 5000,
  batchesPerRun: 100,
};

export interface PurgeSummary {
  readonly projects: number;
  readonly rows: number;
  readonly objects: number;
}

const deferLateRows =
  (projectId: number) =>
  <Value, Failure, Requirements>(
    work: Effect.Effect<Value, Failure, Requirements>,
  ) =>
    Effect.catchIf(work, isConstraintError, (failure) =>
      Effect.logWarning(
        "Project purge deferred: rows arrived late",
        { projectId },
        Cause.fail(failure),
      ).pipe(Effect.as(null)),
    );

type BatchResult = { readonly rows: number; readonly objects: number };

const purgeIdentity = (
  projectId: number,
  limits: PurgeLimits,
  writer: () => Effect.Effect<BuildWriter | undefined, IdentityBuildFailed>,
) =>
  Effect.gen(function* purgeIdentityFiles() {
    const { rows, uncollected } = yield* (yield* Purge).retireIdentity(
      projectId,
    );
    if (uncollected === 0) {
      return rows > 0 ? { rows, objects: 0 } : undefined;
    }
    const opened = yield* writer();
    if (opened === undefined) {
      yield* Effect.logWarning(
        "Project identity purge deferred: no identity writer to drop its files",
        { projectId, builds: uncollected },
      );
      return "waiting" as const;
    }
    const collected = yield* collectIdentityBuilds(opened, {
      projectId,
      graceMs: limits.identityGraceMs ?? WORKER_MS,
      limit: IDENTITY_COLLECT_LIMIT,
    });
    if (collected.mixed.length > 0) {
      yield* Effect.logWarning(
        "Project identity purge deferred: builds share files with others",
        { projectId, builds: collected.mixed.length },
      );
    }
    if (collected.keys.length > 0) {
      const result: BatchResult = {
        rows: rows + collected.keys.length,
        objects: collected.files,
      };
      return result;
    }
    return "waiting" as const;
  });

const purgeBatch = (
  projectId: number,
  limits: PurgeLimits,
  writer: () => Effect.Effect<BuildWriter | undefined, IdentityBuildFailed>,
  emptied: Set<string>,
) =>
  Effect.gen(function* purgeOneBatch() {
    const replays = yield* ReplayStore;
    const symbols = yield* SymbolStore;
    const purge = yield* Purge;
    const limit = limits.rowsPerBatch;
    const objects = yield* replays.deleteProjectPage(projectId);
    if (objects > 0) {
      return { rows: 0, objects };
    }
    const sets = yield* purge.symbolSets(projectId, limit);
    if (sets.length > 0) {
      yield* symbols.remove(objectKeysOf(sets));
      yield* purge.forgetSymbolSets(
        projectId,
        sets.map((row) => row.storageKey),
      );
      return { rows: sets.length, objects: sets.length };
    }
    const left = PROJECT_TABLES.filter((table) => !emptied.has(table));
    for (const table of left) {
      if (table === "basin_identity_state") {
        const identity = yield* purgeIdentity(projectId, limits, writer);
        if (identity !== undefined) {
          return identity;
        }
      }
      const count = yield* purge.deleteRows(table, projectId, limit);
      if (count > 0) {
        const result: BatchResult = { rows: count, objects: 0 };
        return result;
      }
      emptied.add(table);
    }
    if (left.length < PROJECT_TABLES.length) {
      emptied.clear();
      return "recheck" as const;
    }
    const result: BatchResult = { rows: 0, objects: 0 };
    return result;
  });

const purgeProjects = Effect.fn("purgeDeletedProjects")(
  function* purgeDeletedProjects(
    limits: PurgeLimits = PURGE_LIMITS,
    identity?: IdentityWriter,
  ) {
    const fold = yield* Fold;
    const purge = yield* Purge;
    if (yield* purge.outdated) {
      yield* Effect.logWarning(WAITS_FOR_UPDATE);
      return { projects: 0, rows: 0, objects: 0 };
    }
    const replays = yield* ReplayStore;
    let opened: BuildWriter | undefined;
    const writer = () =>
      opened !== undefined || identity === undefined
        ? Effect.succeed(opened)
        : identity.pipe(
            Effect.tap((value) =>
              Effect.sync(() => {
                opened = value;
              }),
            ),
          );
    let batches = 0;
    let projects = 0;
    let rows = 0;
    let objects = 0;
    const all = yield* purge.deleting(ERASURE_LANDING_MS);
    const now = yield* Clock.currentTimeMillis;
    const first = Math.floor(now / 900_000) % Math.max(1, all.length);
    const budget = yield* BlobBudget;
    for (const id of [...all.slice(first), ...all.slice(0, first)]) {
      if (batches >= limits.batchesPerRun || budget?.remaining === 0) {
        break;
      }
      const fenced = yield* fold.apply({
        _tag: "FenceDeletedProject",
        projectId: id,
      });
      if (!fenced) {
        continue;
      }
      let done = false;
      const emptied = new Set<string>();
      while (!done && batches < limits.batchesPerRun) {
        const batch = yield* purgeBatch(id, limits, writer, emptied).pipe(
          Effect.catchTags({
            IdentityBuildFailed: (failure) =>
              Effect.logWarning("Project identity purge deferred", {
                projectId: id,
                cause: String(failure.cause),
              }).pipe(Effect.as(null)),
            ReplayStoreError: (failure) =>
              Effect.logWarning(
                "Project replay purge deferred",
                { projectId: id },
                Cause.fail(failure),
              ).pipe(Effect.as(null)),
            SymbolStoreError: (failure) =>
              Effect.logWarning(
                "Project symbol purge deferred",
                { projectId: id },
                Cause.fail(failure),
              ).pipe(Effect.as(null)),
          }),
          deferLateRows(id),
        );
        if (batch === null) {
          break;
        }
        if (batch === "recheck") {
          continue;
        }
        batches += 1;
        if (batch === "waiting") {
          break;
        }
        rows += batch.rows;
        objects += batch.objects;
        done = batch.rows === 0 && batch.objects === 0;
      }
      if (!done) {
        continue;
      }
      const late = yield* replays
        .deleteProjectPage(id)
        .pipe(
          Effect.catchTag("ReplayStoreError", (failure) =>
            Effect.logWarning(
              "Project replay purge deferred",
              { projectId: id },
              Cause.fail(failure),
            ).pipe(Effect.as(null)),
          ),
        );
      if (late !== 0) {
        objects += late ?? 0;
        continue;
      }
      const removed = yield* purge
        .removeProject(id)
        .pipe(Effect.as(1), deferLateRows(id));
      projects += removed ?? 0;
    }
    const summary: PurgeSummary = { projects, rows, objects };
    return summary;
  },
);

export const purgeDeletedProjects = (
  limits: PurgeLimits = PURGE_LIMITS,
  identity?: IdentityWriter,
) => withBlobBudget(purgeProjects(limits, identity), WORKER_SUBREQUESTS / 5);
