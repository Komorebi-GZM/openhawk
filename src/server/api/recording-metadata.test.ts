import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { missingPerson, uuid5 } from "./recording-metadata.ts";

describe("recording person", () => {
  it.effect("makes RFC 4122 v5 uuids, as Python's uuid5", () =>
    Effect.gen(function* test() {
      expect(
        yield* uuid5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "python.org"),
      ).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect(
    "serializes an unknown person with a uuid derived from the distinct id",
    () =>
      Effect.gen(function* test() {
        expect(yield* missingPerson(1, "user-1")).toEqual({
          id: null,
          name: null,
          distinct_ids: ["user-1"],
          properties: {},
          created_at: null,
          uuid: "6931a681-6e90-500d-8294-14582dcc2e3f",
          last_seen_at: null,
        });
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
