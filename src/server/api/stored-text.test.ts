import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { personFilters } from "./person-filters.ts";
import { storageProblem } from "./stored-text.ts";

const nested = (value: unknown) => {
  let json = value;
  for (let depth = 0; depth < 100_000; depth += 1) {
    json = depth % 2 === 0 ? [json] : { key: json };
  }
  return json;
};

describe("text that a database can't store", () => {
  it("is found in JSON of any depth", () => {
    expect(storageProblem(nested("fine"))).toBeUndefined();
    expect(storageProblem(nested("a\0"))?.code).toBe(
      "null_characters_not_allowed",
    );
    expect(storageProblem(nested({ "\uD800": 1 }))?.code).toBe(
      "surrogate_characters_not_allowed",
    );
  });

  it.effect("is repaired in the parts of a person filter that are read", () =>
    Effect.gen(function* () {
      expect(
        yield* personFilters([
          { key: "a\0", value: ["b\0", 1], more: nested("c") },
          { key: "d", value: "e\uD800", operator: "icontains" },
          { key: "f", operator: "is_set" },
        ]),
      ).toEqual([
        { key: "a\uFFFD", value: ["b\uFFFD", 1] },
        { key: "d", value: "e\uFFFD", operator: "icontains" },
        { key: "f", operator: "is_set" },
      ]);
    }),
  );
});
