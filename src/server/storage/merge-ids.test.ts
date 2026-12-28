import { describe, expect, it } from "@effect/vitest";

import { mergeOf } from "./merge-ids.ts";

const merge = (
  event: string,
  properties: Record<string, unknown>,
  distinctId = "user-1",
) =>
  mergeOf({
    token: "phc_a",
    uuid: "0193f6d2-7c1e-7000-8000-000000000001",
    event,
    distinctId,
    properties,
    timestamp: "2026-12-07T12:00:00.000Z",
    receivedAt: "2026-12-07T12:00:01.000Z",
  });

describe("mergeOf", () => {
  it("links the anonymous id of an $identify", () => {
    expect(merge("$identify", { $anon_distinct_id: "anon-1" })).toEqual({
      source: "anon-1",
      allowIdentified: false,
    });
    expect(merge("a", { $anon_distinct_id: "anon-1" })).toBeNull();
  });

  it("merges an alias into the user, letting only $merge_dangerously take an identified person, as https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/nodejs/src/ingestion/common/persons/person-merge-service.ts#L136-L150", () => {
    expect(merge("$create_alias", { alias: "alias-1" })).toEqual({
      source: "alias-1",
      allowIdentified: false,
    });
    expect(merge("$merge_dangerously", { alias: 42 })).toEqual({
      source: "42",
      allowIdentified: true,
    });
    expect(merge("$create_alias", { alias: "" })).toBeNull();
    expect(merge("$create_alias", {})).toBeNull();
  });

  it.each([
    "user-1",
    " ",
    "Anonymous",
    "'guest'",
    '"NOT_AUTHENTICATED"',
    "NaN",
    "'null'",
    "[object Object]",
    "$posthog_cookieless",
    "a\u0000b",
    "x".repeat(401),
    "\u{1F437}".repeat(401),
  ])(
    "refuses to merge %j, as https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/nodejs/src/common/persons/person-utils.ts#L32-L59",
    (alias) => {
      expect(merge("$create_alias", { alias })).toBeNull();
    },
  );

  it("refuses to merge into an id PostHog refuses", () => {
    expect(merge("$identify", { $anon_distinct_id: "a" }, "None")).toBeNull();
  });

  it("counts an id's length in code points", () => {
    for (const id of ["x".repeat(400), "\u{1F437}".repeat(400)]) {
      expect(merge("$identify", { $anon_distinct_id: id })?.source).toBe(id);
    }
  });
});
