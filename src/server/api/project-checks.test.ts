import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { pathCleaningFilters } from "./project-checks.ts";

const check = (rules: unknown) =>
  pathCleaningFilters("path_cleaning_filters", rules);

const refused = (rules: unknown) =>
  Effect.map(Effect.flip(check(rules)), ({ detail }) => detail);

describe("path cleaning rules", () => {
  it.effect.each([
    [
      [{ regex: "/users/((", alias: "/users/x" }],
      "Invalid path cleaning regex '/users/(('.",
    ],
    [
      [{ regex: "/users/(?=me)", alias: "/users/x" }],
      "Invalid path cleaning regex '/users/(?=me)'.",
    ],
    [
      [{ regex: String.raw`/users/(\d+)`, alias: String.raw`/users/\2` }],
      String.raw`The alias '/users/\2' references capture group \2, but its regex has 1 capture group(s). Add the group to the regex or fix the reference.`,
    ],
    [
      [{ regex: String.raw`/users/\d+`, alias: String.raw`/users/\1` }],
      String.raw`The alias '/users/\1' references capture group \1, but its regex has 0 capture group(s). Add the group to the regex or fix the reference.`,
    ],
    [
      [{ regex: "/(?P<é>a)/(?P<é>b)", alias: "/x" }],
      "Invalid path cleaning regex '/(?P<é>a)/(?P<é>b)'.",
    ],
    [
      [{ regex: "/(?P<caf-é>a)", alias: "/x" }],
      "Invalid path cleaning regex '/(?P<caf-é>a)'.",
    ],
    ["not-a-list", "Must provide a list of path cleaning rules."],
    [
      [{ regex: "", alias: "/users/x" }],
      "A path cleaning rule needs a regex. Remove the rule or give it one.",
    ],
    [
      [{ alias: "/users/<id>" }],
      "A path cleaning rule needs a regex. Remove the rule or give it one.",
    ],
  ])("refuses %j, as PostHog does", ([rules, detail]) =>
    Effect.gen(function* test() {
      expect(yield* refused(rules)).toBe(detail);
    }),
  );

  it.effect.each([
    [[{ regex: String.raw`/users/(\d+)`, alias: String.raw`/users/\1` }]],
    [[{ regex: String.raw`/users/(\d+)`, alias: String.raw`/x/\0` }]],
    [[{ regex: String.raw`/users/\d+`, alias: String.raw`/users/\\1` }]],
    [[{ regex: String.raw`/users/\d+`, alias: "/users/<id>" }]],
    [[{ regex: String.raw`/users/\d+`, alias: String.raw`/users/\²` }]],
    [[{ regex: String.raw`/users/\d+`, alias: String.raw`/users/\٣` }]],
    [[{ regex: String.raw`(?i)/a\-b/(?P<id>\d+)`, alias: String.raw`/\1` }]],
    [[{ regex: "/(?<café>[a-z]+)/(?P<名前>[a-z]+)", alias: String.raw`/\2` }]],
    [[{ regex: String.raw`/users/\d+` }]],
    [[]],
    [["not-a-rule"]],
  ])("keeps %j, as PostHog does", ([rules]) =>
    Effect.gen(function* test() {
      expect(yield* check(rules)).toEqual(rules);
    }),
  );

  it.effect("counts the groups of a pattern with many repeats quickly", () =>
    Effect.gen(function* test() {
      const rules = [{ regex: "(?:a*|b*){28}(x)", alias: String.raw`/\1` }];
      expect(yield* check(rules)).toEqual(rules);
    }),
  );
});
