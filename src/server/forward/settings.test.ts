import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { forwarding } from "./settings.ts";

const read = (env: Record<string, string>) =>
  forwarding.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(env),
    ),
    Effect.match({
      onFailure: (error) => ({ refused: error.message }),
      onSuccess: (state) => state,
    }),
  );

describe("FORWARD_TO", () => {
  it.effect("is off when unset or empty", () =>
    Effect.gen(function* test() {
      expect(yield* read({})).toEqual({ state: "Off" });
      expect(yield* read({ FORWARD_TO: "" })).toEqual({ state: "Off" });
    }),
  );

  it.effect("forwards to the origin it names", () =>
    Effect.gen(function* test() {
      expect(yield* read({ FORWARD_TO: "https://eu.example.com" })).toEqual({
        state: "On",
        origin: "https://eu.example.com",
      });
      expect(yield* read({ FORWARD_TO: "http://127.0.0.1:8800/" })).toEqual({
        state: "On",
        origin: "http://127.0.0.1:8800",
      });
    }),
  );

  it.effect("refuses anything but an http(s) origin with no path", () =>
    Effect.gen(function* test() {
      for (const value of [
        "us.i.example.com",
        "ftp://example.com",
        "https://example.com/ingest",
        "https://example.com/?token=1",
        "https://user:secret@example.com",
      ]) {
        expect(yield* read({ FORWARD_TO: value })).toEqual({
          refused:
            "FORWARD_TO must be an http(s) origin with no path, like https://us.i.example.com.",
        });
      }
    }),
  );
});
