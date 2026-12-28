import { describe, expect, it } from "@effect/vitest";
import { Console, Effect } from "effect";

import { tokenPrefix, warnUnknownTokens } from "./unknown-tokens.ts";
import { WarningThrottle } from "./warning-throttle.ts";

const known = new Map([["phc_known_project_token", 1]]);
const sent = (...tokens: string[]) => tokens.map((token) => ({ token }));

describe("unknown-token warnings", () => {
  it("keeps at most 8 characters and never more than half the token", () => {
    expect(tokenPrefix("phc_ab12cd34ef56gh78")).toBe("phc_ab12");
    expect(tokenPrefix("phc_ab12")).toBe("phc_");
    expect(tokenPrefix("abc")).toBe("a");
    expect(tokenPrefix("x")).toBe("");
  });

  it.effect(
    "logs one console.warn object per prefix, without the full token",
    () =>
      Effect.gen(function* test() {
        const seen: unknown[][] = [];
        const recorder: Console.Console = {
          ...globalThis.console,
          warn: (...args: unknown[]) => {
            seen.push(args);
          },
        };
        const token = "phc_ab12cd34ef56gh78";
        yield* warnUnknownTokens(
          sent(
            token,
            "phc_ab12zzzzzzzz",
            "phc_ffff00001111",
            "phc_known_project_token",
          ),
          known,
          new WarningThrottle(),
        ).pipe(Effect.provideService(Console.Console, recorder));
        expect(seen).toEqual([
          [{ event: "unknown_token", prefix: "phc_ab12", count: 2 }],
          [{ event: "unknown_token", prefix: "phc_ffff", count: 1 }],
        ]);
        expect(JSON.stringify(seen)).not.toContain(token);
      }),
  );
});
