import { expect, it } from "@effect/vitest";
import { Result } from "effect";

import { safeFailure } from "../http/server-errors.ts";
import { catching } from "./errors.ts";

const EMAIL = "alice@example.com";

it("logs where an unexpected compiler error came from, not its text", () => {
  const cause = new TypeError(`${EMAIL}\n    at ${EMAIL}`);
  const parsed = catching(() => {
    throw cause;
  })();
  const failure = Result.isFailure(parsed) ? parsed.failure : undefined;
  expect(failure).toHaveProperty("cause", cause);
  const { error } = safeFailure(failure);
  expect(error).toMatch(/^at .*errors\.test\.ts/u);
  expect(error).not.toContain(EMAIL);
});
