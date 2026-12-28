import { Cause, ConfigProvider, Effect, Exit, Layer } from "effect";
import type { Semaphore } from "effect";
import { ConnectionError, isSqlError } from "effect/sql/SqlError";

import { databaseLayer } from "../../db/database.ts";
import type { DatabaseEnv } from "../../db/database.ts";
import type { CommandReply } from "../../fold/fold-stub.ts";
import { Fold } from "../../fold/fold.ts";
import type { FoldCommand } from "../../fold/fold.ts";
import { FoldD1 } from "../../fold/layer-d1.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { consumeBasin, consumeBasinUncounted } from "./basin-consumer.ts";
import { FoldAttempts } from "./fold-attempts.ts";
import { FoldResult } from "./fold-runner.ts";
import { FoldTelemetry } from "./fold-telemetry.ts";

const foldTick = (
  consume: typeof consumeBasin | typeof consumeBasinUncounted,
) =>
  Effect.gen(function* () {
    const telemetry = new FoldTelemetry();
    const exit = yield* Effect.exit(consume({ telemetry }));
    const ok = Exit.isSuccess(exit);
    const report = telemetry.report(
      ok ? exit.value.status : "failed; last committed cursor retained",
    );
    if (ok) {
      yield* Effect.logInfo("Basin fold tick", {
        ...report,
        consumed: exit.value.consumed,
      });
      return FoldResult.Folded({ report });
    }
    const error = Cause.pretty(exit.cause);
    yield* Effect.logError("Basin fold tick", { ...report, error });
    return FoldResult.Failed({ report, error });
  });

const inFoldObject = <Value, Failure, Requirements>(
  env: DatabaseEnv,
  section: Semaphore.Semaphore,
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.flatMap(
    Effect.fromResult(databaseLayer(env, FoldD1(section))),
    (database) =>
      Effect.scoped(
        Effect.flatMap(
          Layer.build(Layer.mergeAll(database, WebCryptoLayer)),
          (services) => Effect.provideContext(effect, services),
        ),
      ),
  );

const foldWith = (
  env: DatabaseEnv,
  section: Semaphore.Semaphore,
  attempts: FoldAttempts["Service"],
  consume: Parameters<typeof foldTick>[0],
) =>
  inFoldObject(env, section, foldTick(consume)).pipe(
    Effect.provideService(FoldAttempts, attempts),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(env),
    ),
    Effect.catchCause((cause) =>
      Effect.succeed(FoldResult.Failed({ error: Cause.pretty(cause) })),
    ),
  );

export const applyInFoldObject = (
  env: DatabaseEnv,
  section: Semaphore.Semaphore,
  command: FoldCommand,
): Effect.Effect<CommandReply> =>
  inFoldObject(
    env,
    section,
    Effect.flatMap(Fold, (fold) => fold.apply(command)),
  ).pipe(
    Effect.map((result) => ({ ok: true, result }) as const),
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);
      return Effect.succeed({
        ok: false,
        unreachable:
          isSqlError(error) && error.reason instanceof ConnectionError,
        message: Cause.pretty(cause),
      } as const);
    }),
  );

export const foldWithDatabase = (
  env: DatabaseEnv,
  section: Semaphore.Semaphore,
  attempts: FoldAttempts["Service"],
) => foldWith(env, section, attempts, consumeBasin);

export const foldOnWake = (
  env: DatabaseEnv,
  section: Semaphore.Semaphore,
  attempts: FoldAttempts["Service"],
) => foldWith(env, section, attempts, consumeBasinUncounted);
