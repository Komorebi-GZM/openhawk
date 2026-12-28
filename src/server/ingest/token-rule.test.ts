import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { projectToken } from "../api/project-checks.ts";
import { MAX_TOKEN_BYTES, tokenProblem } from "./token-rule.ts";

const savable = (token: string) =>
  Effect.map(Effect.exit(projectToken("api_token", token)), Exit.isSuccess);

describe("project token rule", () => {
  it.each([
    ["", "empty"],
    ["a".repeat(MAX_TOKEN_BYTES + 1), "too_long"],
    ["phc_é", "not_ascii"],
    ["phx_key", "personal_api_key"],
    ["phs_key", "secret_key"],
    ["pha_key", "secret_key"],
    ["phr_key", "secret_key"],
    ["phh_key", "secret_key"],
    ["phe_key", "secret_key"],
    ["phc_\u0000", "null_byte"],
  ])("capture refuses %j as %s", (token, problem) => {
    expect(tokenProblem(token)).toBe(problem);
  });

  it("accepts a 64-byte token", () => {
    expect(tokenProblem("a".repeat(MAX_TOKEN_BYTES))).toBeUndefined();
  });

  it.effect("the project API saves no token capture refuses", () =>
    Effect.gen(function* test() {
      for (const token of [
        "a".repeat(MAX_TOKEN_BYTES + 1),
        "phc_é",
        "phx_key",
        "phs_key",
        "pha_key",
        "phr_key",
        "phh_key",
        "phe_key",
      ]) {
        expect([token, yield* savable(token)]).toEqual([token, false]);
      }
      const longest = `phc_${"a".repeat(MAX_TOKEN_BYTES - 4)}`;
      expect(yield* savable(longest)).toBe(true);
      expect(tokenProblem(longest)).toBeUndefined();
    }),
  );
});
