import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { groupException } from "./fingerprint.test-support.ts";
import {
  TEST_ERROR_DISTINCT_ID,
  TEST_ERROR_TYPE,
  testErrorBatch,
  testErrorEvent,
} from "./test-error.ts";

describe("testErrorEvent", () => {
  it.effect(
    "is a posthog-js style $exception that groups into one issue named as a test",
    () =>
      Effect.gen(function* test() {
        const at = new Date("2026-12-07T12:00:00Z");
        const sent = testErrorBatch("phc_one", "uuid-1", at);
        const first = testErrorEvent("uuid-1", at);
        const second = testErrorEvent("uuid-2", at);
        expect(sent).toEqual({ api_key: "phc_one", batch: [first] });
        expect(first.event).toBe("$exception");
        expect(first.properties).not.toHaveProperty("token");
        expect(first.properties["distinct_id"]).toBe(TEST_ERROR_DISTINCT_ID);
        const grouped = yield* groupException(first.properties);
        expect(grouped.name).toBe(TEST_ERROR_TYPE);
        expect(grouped.description).toMatch(/^Test error/u);
        expect((yield* groupException(second.properties)).fingerprint).toBe(
          grouped.fingerprint,
        );
      }).pipe(Effect.provide(WebCryptoLayer)),
  );
});
