import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  DEFAULT_LAKE_RESPONSE_BYTES,
  LakeResponseCap,
  LakeResponseTooLarge,
  runLakeQuery,
} from "./lake-sql.ts";
import type { LakeResources } from "./lake.ts";

const lake: LakeResources = {
  bucket: { get: async () => null, head: async () => null },
  catalog: {
    accountId: "test",
    bucket: "test",
    warehouse: "test",
    catalogUri: "https://fixture.invalid/catalog",
    sqlUrl: "https://fixture.invalid/sql",
  },
  token: "fixture",
};

interface Probe {
  sent: number;
  cancelled: boolean;
}

const body = (rows: number) =>
  new TextEncoder().encode(
    JSON.stringify({
      success: true,
      result: {
        schema: [{ name: "row" }],
        rows: Array.from({ length: rows }, (_unused, index) => ({
          row: index,
        })),
        metrics: { bytes_scanned: 10, files_scanned: 1 },
      },
    }),
  );

const chunked = (bytes: Uint8Array, probe: Probe) => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const next = bytes.slice(offset, offset + 16);
      offset += next.length;
      probe.sent += next.length;
      controller.enqueue(next);
    },
    cancel: () => {
      probe.cancelled = true;
    },
  });
};

const run = (bytes: Uint8Array, probe: Probe, cap?: number) =>
  runLakeQuery(lake, "SELECT 1").pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(chunked(bytes, probe), {
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(LakeResponseCap, Option.fromUndefinedOr(cap)),
    Effect.result,
  );

describe("the lake response byte guard", () => {
  it.effect("reads a response under the cap whole", () =>
    Effect.gen(function* () {
      const bytes = body(20);
      const probe = { sent: 0, cancelled: false };
      const result = yield* run(bytes, probe, bytes.length);
      expect(Result.isSuccess(result) && result.success.rows).toHaveLength(20);
      expect(Result.isSuccess(result) && result.success.scan).toEqual({
        filesScanned: 1,
        bytesScanned: 10,
      });
      expect(probe.cancelled).toBe(false);
    }),
  );

  it.effect(
    "cancels the read once the body passes the cap and returns no rows",
    () =>
      Effect.gen(function* () {
        const bytes = body(2000);
        const probe = { sent: 0, cancelled: false };
        const result = yield* run(bytes, probe, 100);
        expect(Result.isFailure(result) && result.failure).toEqual(
          new LakeResponseTooLarge({ limit: 100 }),
        );
        expect(probe.cancelled).toBe(true);
        expect(probe.sent).toBeLessThan(200);
      }),
  );

  it.effect("reads a body under the default cap when no cap is set", () =>
    Effect.gen(function* () {
      const bytes = body(2000);
      const probe = { sent: 0, cancelled: false };
      const result = yield* run(bytes, probe);
      expect(Result.isSuccess(result) && result.success.rows).toHaveLength(
        2000,
      );
      expect(probe.sent).toBe(bytes.length);
    }),
  );

  it.effect("caps every read at 16 MiB by default", () =>
    Effect.gen(function* () {
      expect(DEFAULT_LAKE_RESPONSE_BYTES).toBe(16 * 1024 * 1024);
      const big = new Uint8Array(DEFAULT_LAKE_RESPONSE_BYTES + 1).fill(32);
      const result = yield* runLakeQuery(lake, "SELECT 1").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(big, {
                  headers: { "content-type": "application/json" },
                }),
              ),
            ),
          ),
        ),
        Effect.result,
      );
      expect(Result.isFailure(result) && result.failure).toEqual(
        new LakeResponseTooLarge({ limit: DEFAULT_LAKE_RESPONSE_BYTES }),
      );
    }),
  );
});
