import { Effect, Layer } from "effect";
import type { ManagedRuntime } from "effect";

import type { CommandReply } from "../../fold/fold-stub.ts";
import {
  applyInFoldObject,
  foldOnWake,
  foldWithDatabase,
} from "../../server/storage/basin-fold.ts";
import { eraseWithDatabase } from "../../server/storage/event-eraser.ts";
import type { EraseReply } from "../../server/storage/event-eraser.ts";
import type { EventTables } from "../../server/storage/event-tables.ts";
import type { FoldResult } from "../../server/storage/fold-runner.ts";
import { foldObject } from "./fold-object.ts";
import { housekeepLake } from "./housekeeping.ts";
import type { Lake } from "./lake.ts";
import { eraserServices, foldServices } from "./services.ts";

export const basinFold = (
  runtime: ManagedRuntime.ManagedRuntime<Lake, never>,
) => {
  const run = (
    env: Env,
    fold: Effect.Effect<FoldResult, never, EventTables>,
  ): Promise<FoldResult> =>
    runtime.runPromise(
      Effect.scoped(
        Effect.flatMap(Layer.build(foldServices(env)), (services) =>
          Effect.provideContext(fold, services),
        ),
      ),
    );
  return foldObject<Env>({
    onTick: (env, section, attempts): Promise<FoldResult> =>
      run(env, foldWithDatabase(env, section, attempts)),
    onWake: (env, section, attempts): Promise<FoldResult> =>
      run(env, foldOnWake(env, section, attempts)),
    onApply: (env, section, command): Promise<CommandReply> =>
      runtime.runPromise(applyInFoldObject(env, section, command)),
    onHousekeep: (env, at, stillRunning): Effect.Effect<void, unknown> =>
      Effect.flatMap(runtime.contextEffect, (services) =>
        Effect.provideContext(housekeepLake(env, at, stillRunning), services),
      ),
    onErase: (env): Promise<EraseReply> =>
      runtime.runPromise(
        Effect.scoped(
          Effect.flatMap(Layer.build(eraserServices(env)), (services) =>
            Effect.provideContext(eraseWithDatabase(env), services),
          ),
        ),
      ),
  });
};
