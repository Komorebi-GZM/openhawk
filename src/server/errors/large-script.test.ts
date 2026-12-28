import { expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { Digest } from "effect/crypto";

import { symbolSet } from "../testing/test-bundle.ts";
import { groupException } from "./fingerprint.test-support.ts";
import { readSourceAndMap } from "./symbol-data.ts";
import { buildIndex, loadIndex } from "./symbol-index.ts";
import { symbolicate } from "./symbolicate.ts";

const LIMIT = 3 * 1024 * 1024;

const groupIn = (length: number, sent: string, colno: number) => {
  const map = JSON.stringify({
    version: 3,
    sources: ["src/a.ts"],
    names: [],
    mappings: "AAAA,UACA",
  });
  const bytes = symbolSet(`${sent}()`.padEnd(length), map);
  const index = loadIndex(
    buildIndex(Result.getOrThrow(readSourceAndMap(bytes))),
  );
  const frame = { chunk_id: "c", function: sent, lineno: 1, colno };
  const event = {
    $exception_list: [{ type: "E", stacktrace: { frames: [frame] } }],
  };
  return Effect.map(
    groupException(symbolicate(event, () => index)),
    ({ fingerprint }) => fingerprint,
  );
};

it.effect("a script over the limit groups by the original position", () =>
  Effect.gen(function* () {
    const first = yield* groupIn(LIMIT + 1, "a", 1);
    expect(yield* groupIn(LIMIT + 1, "b", 1)).toBe(first);
    expect(yield* groupIn(LIMIT + 1, "a", 11)).not.toBe(first);
    expect(yield* groupIn(LIMIT, "b", 1)).not.toBe(
      yield* groupIn(LIMIT, "a", 1),
    );
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);
