import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { CaptureV1Error, decodeV1Body } from "./capture-v1-request.ts";

describe("decodeV1Body", () => {
  it.effect("refuses bytes that aren't zstd with PostHog's wording", () =>
    Effect.gen(function* test() {
      expect(
        yield* Effect.flip(
          decodeV1Body(new TextEncoder().encode("{}"), "zstd"),
        ),
      ).toStrictEqual(
        new CaptureV1Error({
          status: 400,
          error: "request_decoding_error",
          description: "Failed to decode request body.",
        }),
      );
    }),
  );
});
