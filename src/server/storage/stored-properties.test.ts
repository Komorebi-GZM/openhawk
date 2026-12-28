import { describe, expect, it } from "@effect/vitest";

import { storedProperties } from "./stored-properties.ts";

describe("the properties PostHog stores", () => {
  it("drops $process_person_profile unless it is false", () => {
    for (const flag of [true, "yes", null]) {
      expect(
        storedProperties("test event", {
          $process_person_profile: flag,
          other: "value",
        }),
      ).toEqual({ other: "value" });
    }
    const personless = { $process_person_profile: false, other: "value" };
    expect(storedProperties("test event", personless)).toEqual(personless);
  });

  it("drops $set and $set_once from exceptions and keeps the flag", () => {
    const kept = {
      $exception_list: [{ type: "Error", value: "Test" }],
      $process_person_profile: true,
    };
    expect(
      storedProperties("$exception", {
        ...kept,
        $set: { email: "new@example.com" },
        $set_once: { first_seen: "2024-01-01" },
      }),
    ).toEqual(kept);
  });

  it("drops $heatmap_data from every event", () => {
    for (const event of ["$pageview", "$exception", "$ai_generation"]) {
      expect(
        storedProperties(event, {
          $heatmap_data: { "https://a.test/": [{ x: 1, y: 2 }] },
          $current_url: "https://a.test/",
        }),
      ).toEqual({ $current_url: "https://a.test/" });
    }
  });

  it("drops what older posthog-js versions sent from their cache", () => {
    for (const event of ["$pageview", "$exception", "$ai_generation"]) {
      expect(
        storedProperties(event, {
          ph_product_tours: [{ name: "Tour" }],
          $product_tours_activated: ["intro"],
          $override_feature_flag_payloads: { abc: 12 },
          ph_product_tours_foo: "kept",
        }),
      ).toEqual({ ph_product_tours_foo: "kept" });
    }
  });

  it("drops $set and $set_once from AI events", () => {
    expect(
      storedProperties("$ai_generation", {
        $process_person_profile: true,
        $set: { email: "user@example.com" },
        $set_once: { initial_referrer: "google" },
        $current_url: "http://example.com",
        foo: "bar",
      }),
    ).toEqual({ $current_url: "http://example.com", foo: "bar" });
  });
});
