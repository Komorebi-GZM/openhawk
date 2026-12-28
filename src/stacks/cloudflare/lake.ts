import { Context, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { lakeSetup, readyLake } from "../../cloud/lake/lake.ts";
import type {
  LakeEnv,
  LakeResources,
  LakeSetup,
} from "../../cloud/lake/lake.ts";
import type { EventStream } from "../../server/storage/event-stream.ts";
import { LakeUpkeep } from "../../server/storage/lake-upkeep.ts";
import { pipelineEventStream } from "./event-stream.ts";
import { r2CatalogUpkeep } from "./lake-upkeep.ts";

export class Lake extends Context.Service<
  Lake,
  {
    readonly setup: (env: LakeEnv) => LakeSetup;
    readonly stream: (env: Env) => EventStream["Service"];
    readonly upkeep: (lake: LakeResources) => Layer.Layer<LakeUpkeep>;
  }
>()("openhawk/Lake") {}

export const cloudflareLakeSetup = (env: LakeEnv) =>
  lakeSetup(env, Reflect.get(env, "BASIN_TOKEN"));

export const cloudflareLake = Layer.succeed(Lake, {
  setup: cloudflareLakeSetup,
  stream: (env) => pipelineEventStream(env.EVENTS),
  upkeep: (lake) =>
    Layer.provide(
      Layer.effect(LakeUpkeep, r2CatalogUpkeep(lake)),
      FetchHttpClient.layer,
    ),
});

export const configuredLake = (env: LakeEnv) =>
  Effect.map(Lake, (lake) => readyLake(lake.setup(env)));
