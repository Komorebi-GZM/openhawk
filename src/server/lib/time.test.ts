import { describe, expect, it } from "@effect/vitest";

import { postHogIsoAt } from "./time.ts";

describe("postHogIsoAt", () => {
  it("writes six fractional digits, as PostHog's API does", () => {
    expect(postHogIsoAt(Date.UTC(2026, 11, 9, 19, 9, 17, 638))).toBe(
      "2026-12-09T19:09:17.638000Z",
    );
    expect(postHogIsoAt(Date.UTC(2026, 11, 9, 19, 9, 17, 5))).toBe(
      "2026-12-09T19:09:17.005000Z",
    );
  });

  it("leaves the fraction out of a whole second", () => {
    expect(postHogIsoAt(Date.UTC(2026, 11, 9, 19))).toBe(
      "2026-12-09T19:00:00Z",
    );
  });
});
