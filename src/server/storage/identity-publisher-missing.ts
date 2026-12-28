import { Effect } from "effect";

import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import { buildProbe, probeMatches } from "./identity-build.ts";
import { failureText } from "./identity-failures.ts";
import type { LakeSeqQuery } from "./identity-log.ts";

const RECHECK_MS = 10 * 60 * 1000;

type LakeCheck = NonNullable<IdentityBuilds["Service"]["lakeCheck"]>;

const forgetIfMissing = (
  projectId: number,
  lake: LakeSeqQuery,
  { forget, found, suspect }: LakeCheck,
  recheckMs: number,
) =>
  Effect.gen(function* () {
    const pointer = yield* (yield* IdentityBuilds).pointer(projectId);
    if (typeof pointer?.buildId !== "string") {
      return false;
    }
    const build = { ...pointer, id: pointer.buildId };
    const totals = yield* lake((table) => buildProbe(table, projectId, build));
    if (totals.length !== 1) {
      return false;
    }
    if (probeMatches(build, totals)) {
      yield* found(projectId, build.id);
      return false;
    }
    if (!(yield* forget(projectId, pointer, recheckMs))) {
      yield* suspect(projectId, pointer);
      return false;
    }
    yield* Effect.logWarning("Identity build missing from the lake", {
      projectId,
      build: pointer.buildId,
    });
    return true;
  });

export const forgetMissingBuilds = (
  lake: LakeSeqQuery,
  at: Date,
  recheckMs = RECHECK_MS,
) =>
  Effect.gen(function* () {
    const { lakeCheck } = yield* IdentityBuilds;
    if (lakeCheck === undefined) {
      return [];
    }
    const due = yield* lakeCheck.due(at.getUTCMinutes(), recheckMs);
    return yield* Effect.filter(due, (projectId) =>
      forgetIfMissing(projectId, lake, lakeCheck, recheckMs).pipe(
        Effect.timeout(30_000),
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("Identity build not checked", {
              projectId,
              error: failureText(cause),
            }),
            false,
          ),
        ),
      ),
    );
  });
