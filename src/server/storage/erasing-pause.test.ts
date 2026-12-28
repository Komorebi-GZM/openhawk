import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { erasingPaused } from "./erasing-pause.ts";

const read = (env: Record<string, string>) =>
  erasingPaused.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(env),
    ),
    Effect.match({
      onFailure: ({ message }) => message,
      onSuccess: (paused) => paused,
    }),
  );

describe("PAUSE_ERASING", () => {
  it.effect("is off unless it is true", () =>
    Effect.gen(function* () {
      expect(yield* read({})).toBe(false);
      expect(yield* read({ PAUSE_ERASING: "" })).toBe(false);
      expect(yield* read({ PAUSE_ERASING: "false" })).toBe(false);
      expect(yield* read({ PAUSE_ERASING: "true" })).toBe(true);
    }),
  );

  it.effect("refuses anything else", () =>
    Effect.gen(function* () {
      for (const value of ["1", "yes", "TRUE", "paused", " true"]) {
        expect(yield* read({ PAUSE_ERASING: value })).toBe(
          "PAUSE_ERASING must be true or false.",
        );
      }
    }),
  );
});
