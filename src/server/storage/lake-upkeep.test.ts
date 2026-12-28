import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { r2CatalogUpkeep } from "../../stacks/cloudflare/lake-upkeep.ts";
import {
  cloudDefaults,
  cloudflare,
  lake,
} from "../testing/cloudflare-catalog.ts";
import type { LakeUpkeepUnderTest } from "./lake-upkeep.contract.ts";
import { lakeUpkeepContract } from "./lake-upkeep.contract.ts";

const refusingPosts = (account: ReturnType<typeof cloudDefaults>) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      Effect.provide(
        Effect.service(HttpClient.HttpClient),
        cloudflare(account),
      ),
      (client) =>
        HttpClient.make((request) =>
          request.method === "POST"
            ? Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    {
                      success: false,
                      result: null,
                      errors: [{ code: 10_001, message: "Refused" }],
                    },
                    { status: 500 },
                  ),
                ),
              )
            : client.execute(request),
        ),
    ),
  );

const unreachable = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          description: `connection refused for ${lake.token}`,
        }),
      }),
    ),
  ),
);

const on = <Requirements>(
  layer: Layer.Layer<HttpClient.HttpClient, never, Requirements>,
) => Effect.provide(r2CatalogUpkeep(lake), layer);

const r2Catalog: LakeUpkeepUnderTest = {
  open: Effect.gen(function* () {
    const account = cloudDefaults();
    const empty = cloudDefaults();
    empty.tables.clear();
    return {
      upkeep: yield* on(cloudflare(account)),
      withoutTables: yield* on(cloudflare(empty)),
      refusingWrites: yield* on(refusingPosts(account)),
      unreachable: yield* on(unreachable),
      secret: lake.token,
      credential: Effect.sync(() => account.credential),
    };
  }),
};

describe.each([["the R2 Data Catalog API (stand-in)", r2Catalog]])(
  "LakeUpkeep on %s",
  (_name, under) => {
    lakeUpkeepContract(under);
  },
);

describe("when Cloudflare works on the events table next", () => {
  it.effect.each([
    ["2026-12-22T19:34:32.198592Z", Date.parse("2026-12-22T19:34:32.198Z")],
    [null, undefined],
    ["later", undefined],
    [7, undefined],
  ] as const)("reads %s without failing", ([answered, expected]) =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.tables.set("openhawk.events_v1", {
        compaction: { state: "enabled", next_eligible_at: answered },
      });
      const upkeep = yield* on(cloudflare(account));
      const config = Option.getOrThrow(yield* upkeep.read("events"));
      expect(config.compaction?.nextAt).toBe(expected);
    }),
  );

  it.effect.each([
    ["running", true],
    ["scheduled", undefined],
    ["held_after_user_error", undefined],
    [undefined, undefined],
    [7, undefined],
  ] as const)("reads the reason %s", ([reason, running]) =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.tables.set("openhawk.events_v1", {
        compaction: { state: "enabled", next_eligible_reason: reason },
      });
      const upkeep = yield* on(cloudflare(account));
      const config = Option.getOrThrow(yield* upkeep.read("events"));
      expect(config.compaction?.running).toBe(running);
    }),
  );
});
