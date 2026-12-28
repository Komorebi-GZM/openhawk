import { Effect } from "effect";

import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import type { RetiredBuild } from "../../identity-log/identity-builds.ts";
import type { BuildWriter, CollectResult } from "./identity-build.ts";
import { buildKey } from "./identity-build.ts";
import { WORKER_MS } from "./identity-publisher-pointer.ts";

const RETIRED_MS = 2 * WORKER_MS;

const keyOf = (build: RetiredBuild) => buildKey(build.projectId, build.buildId);

interface CollectSummary {
  readonly builds: readonly string[];
  readonly keys: readonly string[];
  readonly files: number;
  readonly rows: number;
  readonly mixed: readonly string[];
}

export const collectIdentityBuilds = (
  writer: BuildWriter,
  options: {
    readonly graceMs?: number;
    readonly limit?: number;
    readonly projectId?: number;
  } = {},
) =>
  Effect.gen(function* collect() {
    const builds = yield* IdentityBuilds;
    const none: CollectSummary = {
      builds: [],
      keys: [],
      files: 0,
      rows: 0,
      mixed: [],
    };
    const due = yield* builds.collectable({
      graceMs: options.graceMs ?? RETIRED_MS,
      limit: options.limit ?? 100,
      projectId: options.projectId,
    });
    if (due.length === 0) {
      return none;
    }
    const result: CollectResult = yield* writer.collect(
      new Set(due.map((row) => keyOf(row))),
    );
    const done = new Set(result.collected);
    for (const build of due) {
      if (done.has(keyOf(build))) {
        yield* builds.markCollected(build);
      }
    }
    yield* builds.dropOldPins;
    const summary: CollectSummary = {
      builds: due
        .filter((row) => done.has(keyOf(row)))
        .map((row) => row.buildId),
      keys: due.map((row) => keyOf(row)).filter((key) => done.has(key)),
      files: result.files,
      rows: result.rows,
      mixed: result.mixed,
    };
    return summary;
  });
