// hogql-parser 1.3.85 on _test_parser.py inputs
import { describe, expect, it } from "@effect/vitest";

import { HawkQLError } from "./errors.ts";
import { parse, parseExpression } from "./parser.ts";
import { canonicalExpr, canonicalQuery } from "./testing/canonical.ts";
import goldens from "./testing/posthog-parser-goldens.json" with { type: "json" };

type Outcome =
  | { readonly kind: "ok"; readonly canonical: string }
  | {
      readonly kind: "rejected";
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "crashed"; readonly error: string };

const run = (kind: string, input: string): Outcome => {
  try {
    const canonical =
      kind === "select"
        ? canonicalQuery(parse(input))
        : canonicalExpr(parseExpression(input));
    return { kind: "ok", canonical };
  } catch (error) {
    return error instanceof HawkQLError && error.status === 400
      ? { kind: "rejected", code: error.code, message: error.message }
      : { kind: "crashed", error: String(error) };
  }
};

const results = goldens.cases.map((golden) => ({
  golden,
  outcome: run(golden.kind, golden.input),
}));

const inputsWhere = (
  test: (entry: (typeof results)[number]) => boolean,
): string[] =>
  results.filter((entry) => test(entry)).map((entry) => entry.golden.input);

describe("PostHog parser differential (_test_parser.py, hogql-parser 1.3.85)", () => {
  it("never throws anything but a 400", () => {
    expect(inputsWhere(({ outcome }) => outcome.kind === "crashed")).toEqual(
      [],
    );
  });

  it("rejects everything PostHog rejects", () => {
    expect(
      inputsWhere(
        ({ golden, outcome }) =>
          golden.posthog === "error" && outcome.kind !== "rejected",
      ),
    ).toEqual([]);
  });

  it("rejects every construct outside the HawkQL subset", () => {
    expect(
      inputsWhere(
        ({ golden, outcome }) =>
          golden.posthog === "outsideSubset" && outcome.kind !== "rejected",
      ),
    ).toEqual([]);
  });

  it("builds the same tree as PostHog for everything both accept", () => {
    const mismatches = results.flatMap(({ golden, outcome }) =>
      golden.posthog === "ok" &&
      outcome.kind === "ok" &&
      outcome.canonical !== golden.canonical
        ? [
            {
              input: golden.input,
              posthog: golden.canonical,
              openhawk: outcome.canonical,
            },
          ]
        : [],
    );
    expect(mismatches).toEqual([]);
  });

  it("refuses a malformed INTERVAL string with PostHog's message", () => {
    const cases = results.flatMap(({ golden, outcome }) => {
      const message = "message" in golden ? golden.message : undefined;
      return typeof message === "string" &&
        message.startsWith("Unsupported interval") &&
        !(outcome.kind === "rejected" && outcome.code === "unsupported_syntax")
        ? [{ input: golden.input, message, outcome }]
        : [];
    });
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(
      cases.filter(
        ({ message, outcome }) =>
          outcome.kind !== "rejected" ||
          outcome.code !== "bad_interval" ||
          outcome.message !== message,
      ),
    ).toEqual([]);
  });

  it("keeps the agreed coverage", () => {
    const matched = results.filter(
      ({ golden, outcome }) => golden.posthog === "ok" && outcome.kind === "ok",
    ).length;
    expect(matched).toBeGreaterThanOrEqual(286);
  });

  it("accepts PostHog's comments, trailing ';' and escapes, except template strings", () => {
    const lexical = /--|\/\/|\/\*|#|;|\\|\p{Cc}/u;
    const refused = results.flatMap(({ golden, outcome }) =>
      golden.posthog === "ok" &&
      outcome.kind === "rejected" &&
      lexical.test(golden.input)
        ? [[golden.line, outcome.code]]
        : [],
    );
    expect(refused).toEqual([
      [3759, "unsupported_syntax"],
      [3766, "unsupported_syntax"],
      [4482, "unsupported_syntax"],
      [4519, "unsupported_syntax"],
      [7893, "unsupported_syntax"],
      [7894, "unsupported_syntax"],
      [7895, "unsupported_syntax"],
    ]);
  });
});
