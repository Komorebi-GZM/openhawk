import { Effect, Layer, Option } from "effect";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import type { LakeResources } from "../../cloud/lake/lake.ts";
import { EventFiles } from "../../server/storage/event-files.ts";
import { EventStream } from "../../server/storage/event-stream.ts";
import { EventTables } from "../../server/storage/event-tables.ts";
import { FoldRunner } from "../../server/storage/fold-runner.ts";
import { IdentityBuildFailed } from "../../server/storage/identity-build-rows.ts";
import { LakeUpkeep } from "../../server/storage/lake-upkeep.ts";
import { ReplayStore } from "../../server/storage/replay-store.ts";
import { SymbolStore } from "../../server/storage/symbol-store.ts";
import { blobStores } from "./blobs.ts";
import { r2EventFiles } from "./event-files.ts";
import { r2EventTables } from "./event-tables.ts";
import { durableObjectFoldRunner } from "./fold-runner.ts";
import { configuredLake, Lake } from "./lake.ts";

const stores = (env: Env) => {
  const { replays, symbols } = blobStores(env);
  return Layer.merge(
    Layer.succeed(ReplayStore, replays),
    Layer.succeed(SymbolStore, symbols),
  );
};

const foldRunner = (env: Env) =>
  Layer.succeed(FoldRunner, durableObjectFoldRunner(env.BASIN_FOLD));

export const requestServices = (env: Env) =>
  Layer.unwrap(
    Effect.map(Lake, (lake) =>
      Layer.mergeAll(
        Layer.succeed(EventStream, lake.stream(env)),
        stores(env),
        foldRunner(env),
      ),
    ),
  );

export const jobServices = (env: Env, resources: LakeResources) =>
  Layer.unwrap(
    Effect.map(Lake, (lake) =>
      Layer.mergeAll(
        Layer.succeed(EventTables, r2EventTables(resources)),
        lake.upkeep(resources),
        stores(env),
        foldRunner(env),
      ),
    ),
  );

const NO_LAKE = "Missing Basin catalog, bucket or token";

const withoutLake: EventTables["Service"] = {
  events: Effect.fail(new LakeTableError({ message: NO_LAKE })),
  identityBuilds: Effect.fail(
    new IdentityBuildFailed({ cause: new Error(NO_LAKE) }),
  ),
};

export const foldServices = (env: Env) =>
  Layer.effect(
    EventTables,
    Effect.map(
      configuredLake(env),
      Option.match({ onNone: () => withoutLake, onSome: r2EventTables }),
    ),
  );

export const eraserServices = (env: Env) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const lake = yield* Lake;
      return Option.match(yield* configuredLake(env), {
        onNone: () =>
          Layer.succeed(EventFiles, {
            open: Effect.fail(new LakeTableError({ message: NO_LAKE })),
          }),
        onSome: (resources) =>
          Layer.effect(
            EventFiles,
            Effect.map(LakeUpkeep, (upkeep) => r2EventFiles(resources, upkeep)),
          ).pipe(Layer.provide(lake.upkeep(resources))),
      });
    }),
  );
