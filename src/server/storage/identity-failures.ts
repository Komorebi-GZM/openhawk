import { Cause, Effect, Predicate } from "effect";

import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import type { IdentityFailure } from "../../identity-log/identity-builds.ts";
import { IdentityBuildFailed } from "./identity-build-rows.ts";

const REPORT_AFTER_FAILURES = 3;
const ERROR_CHARS = 4000;

const reasons = (error: unknown): readonly string[] => [
  String(error),
  ...(Predicate.hasProperty(error, "cause") && error.cause !== undefined
    ? reasons(error.cause)
    : []),
];

export const failureText = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return (
    error instanceof IdentityBuildFailed
      ? reasons(error.cause).join("\ncaused by ")
      : Cause.pretty(cause)
  )
    .replaceAll(/bearer\s+[^\s"',]+/giu, "Bearer <redacted>")
    .slice(0, ERROR_CHARS);
};

const recordFailure = (failure: IdentityFailure) =>
  Effect.gen(function* () {
    const held = yield* (yield* IdentityBuilds).recordFailure(failure);
    if (held !== null && held.failures >= REPORT_AFTER_FAILURES) {
      yield* Effect.logError(
        "Identity work keeps failing, so merged people and deletions may not show in queries. Events are still captured. Fix the cause below; this clears once the work succeeds.",
        {
          failures: held.failures,
          blocked_since: held.blockedSince,
          ...failure,
        },
      );
    }
  });

export const reportIdentityFailures = (failures: readonly IdentityFailure[]) =>
  Effect.gen(function* () {
    const cleared = yield* (yield* IdentityBuilds).clearFailure(
      failures.some(({ projectId }) => projectId === null),
    );
    if (cleared !== null) {
      yield* Effect.logInfo("Identity work recovered", {
        failures: cleared.failures,
        blocked_since: cleared.blockedSince,
      });
    }
    yield* Effect.forEach(failures, recordFailure, { discard: true });
  });
