import { describe, expect, it } from "@effect/vitest";

import { servedByApi } from "./api-paths.ts";

describe("servedByApi", () => {
  it.each([
    "/api/projects/1/persons/",
    "/api",
    "/e",
    "/e/",
    "/i/v0/e/",
    "/i/v1/analytics/events",
    "/batch/",
    "/s/",
    "/capture",
    "/flags/",
    "/array/phc_a/config.js",
    "/static/array.js",
  ])("sends %s to the API", (path) => {
    expect(servedByApi(path)).toBe(true);
  });

  it.each([
    "/",
    "/project/1",
    "/project/1/sql",
    "/settings",
    "/_serverFn/abc",
    "/assets/main.js",
    "/sql",
    "/errors",
    "//e",
    "/E",
    "/%65",
  ])("sends %s to the pages", (path) => {
    expect(servedByApi(path)).toBe(false);
  });
});
