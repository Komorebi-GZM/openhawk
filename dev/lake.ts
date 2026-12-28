import { Effect, Layer } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import type { LakeEnv } from "../src/cloud/lake/lake.ts";
import { lakeSetup, readyLake } from "../src/cloud/lake/lake.ts";
import { EventStreamUnavailable } from "../src/server/storage/event-stream.ts";
import { LakeUpkeep } from "../src/server/storage/lake-upkeep.ts";
import { basinEventQuery } from "../src/stacks/cloudflare/event-query.ts";
import { Lake } from "../src/stacks/cloudflare/lake.ts";

const standInSetup = (url: string) => (env: LakeEnv) =>
  lakeSetup(
    {
      LAKE: env.LAKE,
      LAKE_CATALOG: {
        accountId: "stand-in",
        bucket: "lake",
        warehouse: "stand-in",
        catalogUri: `${url}/catalog`,
        sqlUrl: `${url}/query`,
      },
    },
    "stand-in",
  );

export const standInEventQuery = (url: string) => (env: LakeEnv) =>
  basinEventQuery(readyLake(standInSetup(url)(env)));

export const standInLake = (url: string) =>
  Layer.succeed(Lake, {
    setup: standInSetup(url),
    stream: () => ({
      append: (records) =>
        HttpClient.execute(
          HttpClientRequest.post(new URL("/append", url)).pipe(
            HttpClientRequest.bodyJsonUnsafe(records),
          ),
        ).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.text),
          Effect.asVoid,
          Effect.mapError((cause) => new EventStreamUnavailable({ cause })),
          Effect.provide(FetchHttpClient.layer),
        ),
    }),
    upkeep: () =>
      Layer.succeed(LakeUpkeep, {
        read: () => Effect.succeedNone,
        write: () => Effect.void,
        storeCredential: Effect.void,
        redact: (text) => text,
      }),
  });
