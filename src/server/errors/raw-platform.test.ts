import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { analyzeException } from "./exception-properties.ts";

const stack = (frames: unknown[], type = "raw") => ({
  stacktrace: { type, frames },
});
const valid = { platform: "web:javascript", filename: "app.js" };
const missing = { filename: "app.js" };
const analyze = (list: unknown[]) =>
  analyzeException({ $exception_list: list }).pipe(
    Effect.provide(Digest.layerWebCrypto),
  );

it.effect(
  "finds missing raw platform before malformed siblings discard the decoded list",
  () =>
    Effect.gen(function* test() {
      for (const list of [
        [stack([{ filename: 12 }])],
        [stack([valid]), stack([missing])],
        [{ type: 42 }, stack([missing])],
        [stack([null, missing, valid])],
        [stack([missing]), null],
      ]) {
        expect(yield* analyze(list)).toEqual({
          group: null,
          properties: {
            $exception_list: list,
            $cymbal_errors: ["missing field `platform`"],
          },
        });
      }
    }),
);
it.effect(
  "keeps existing classification for null or non-object frames, non-raw stacks and present platforms",
  () =>
    Effect.gen(function* test() {
      for (const exception of [
        stack([null]),
        stack([[]]),
        stack([valid]),
        stack([{ platform: "unknown" }]),
        stack([{ platform: null }]),
        stack([missing], "processed"),
        stack([]),
        { stacktrace: { frames: [missing] } },
      ]) {
        expect((yield* analyze([exception])).group).not.toBeNull();
      }
    }),
);
