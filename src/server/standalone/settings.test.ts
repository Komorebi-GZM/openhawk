import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit } from "effect";

import { accessSettings } from "./settings.ts";

const VALID = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_AUD: "3".repeat(64),
  ACCESS_MCP_AUD: "4".repeat(64),
  ACCESS_ALLOWED_EMAILS: "Owner@Example.com, teammate@example.com",
};

const parse = (settings: Record<string, string | undefined>) =>
  accessSettings.parse(ConfigProvider.fromUnknown(settings));

describe("Access settings", () => {
  it.effect("reads a complete gate, with emails trimmed and lowercased", () =>
    Effect.gen(function* () {
      const settings = yield* parse(VALID);
      expect(settings.emails).toEqual([
        "owner@example.com",
        "teammate@example.com",
      ]);
    }),
  );

  it.effect("refuses to run without a usable gate", () =>
    Effect.gen(function* () {
      const broken: readonly Record<string, string | undefined>[] = [
        { ACCESS_ALLOWED_EMAILS: undefined },
        { ACCESS_ALLOWED_EMAILS: "" },
        { ACCESS_ALLOWED_EMAILS: " , " },
        { ACCESS_ALLOWED_EMAILS: "owner@example.com, not-an-email" },
        { ACCESS_ALLOWED_EMAILS: "owner@example.com, OWNER@example.com" },
        { ACCESS_AUD: undefined },
        { ACCESS_AUD: "3".repeat(63) },
        { ACCESS_MCP_AUD: undefined },
        { ACCESS_TEAM_DOMAIN: undefined },
        { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com" },
        { ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com/" },
      ];
      for (const change of broken) {
        const result = yield* Effect.exit(parse({ ...VALID, ...change }));
        expect(Exit.isFailure(result), JSON.stringify(change)).toBe(true);
      }
    }),
  );
});
