import { describe, expect, it } from "@effect/vitest";

import { deviceOf, propertyLabel } from "./property-text.ts";

describe("propertyLabel", () => {
  it.each([
    ["$os", "OS"],
    ["$browser_version", "Browser version"],
    ["$current_url", "Current URL"],
    ["$geoip_city_name", "City name"],
    ["$initial_geoip_city_name", "Initial city name"],
  ])("reads %s as %s", (key, label) => {
    expect(propertyLabel(key)).toBe(label);
  });

  it("keeps the names an app chose itself", () => {
    expect(propertyLabel("plan_id")).toBe("plan_id");
  });
});

describe("deviceOf", () => {
  it.each([
    [{ $browser: "Safari", $os: "iOS" }, "Safari on iOS"],
    [{ $browser: "Safari" }, "Safari"],
    [{ $os: "iOS" }, "iOS"],
    [{ $browser: " ", $os: 7 }, ""],
  ])("reads %o as %s", (properties, device) => {
    expect(deviceOf(properties)).toBe(device);
  });
});
