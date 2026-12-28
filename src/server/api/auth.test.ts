import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { hashedKey } from "../testing/keys.ts";

it.effect("stores API keys as their lowercase hex SHA-256", () =>
  Effect.gen(function* test() {
    expect(yield* hashedKey("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  }),
);
