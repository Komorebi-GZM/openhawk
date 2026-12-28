import { describe, expect, it } from "@effect/vitest";

import manifest from "../../everyapp.config.ts";

// EveryApp packages/perimeter/src/install/access-plan.ts:96-187 at 726a0d67
const MAX_OVERRIDES_PER_DESTINATION = 25;
const MAX_PATTERN_LENGTH = 512;
const PROTECTED_RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource";

type Route = { readonly path: string; readonly bearer?: true };
type Dropped = { path: string; reason: "not_expressible" | "too_many" };

const accessPathPattern = (path: string): string | null => {
  if (!path.startsWith("/")) {
    return null;
  }
  const segments = path.split("/").map((segment, index) => {
    if (index === 0) {
      return segment;
    }
    const collapsed = segment.replaceAll(/\*{2,}/gu, "*");
    return /^:[A-Za-z_][A-Za-z0-9_]*$/u.test(collapsed) ? "*" : collapsed;
  });
  if (segments.some((segment) => (segment.match(/\*/gu) ?? []).length > 1)) {
    return null;
  }
  const pattern = segments.join("/");
  return pattern.length > MAX_PATTERN_LENGTH ? null : pattern;
};

const plan = (routes: readonly Route[]) => {
  const bearer = routes
    .filter((route) => route.bearer)
    .map((route) => route.path);
  const open = routes
    .filter((route) => !route.bearer)
    .map((route) => route.path);
  const patterns: string[] =
    bearer.length > 0 ? [PROTECTED_RESOURCE_METADATA_PATH] : [];
  const dropped: Dropped[] = [];
  for (const path of [...bearer, ...open]) {
    const pattern = accessPathPattern(path);
    if (pattern === null) {
      dropped.push({ path, reason: "not_expressible" });
    } else if (patterns.includes(pattern)) {
      continue;
    } else if (patterns.length >= MAX_OVERRIDES_PER_DESTINATION) {
      dropped.push({ path, reason: "too_many" });
    } else {
      patterns.push(pattern);
    }
  }
  return { patterns, dropped };
};

const letThrough = (patterns: readonly string[], path: string) =>
  patterns.some((pattern) =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/gu, String.raw`\$&`))
        .join(".*")}$`,
      "u",
    ).test(path),
  );

const SDK_PATHS = [
  "/e/",
  "/i/v0/e",
  "/i/v0/e/",
  "/i/v0/ai/batch",
  "/i/v0/ai/batch/",
  "/i/v1/analytics/events",
  "/i/v1/analytics/events/",
  "/capture/",
  "/track/",
  "/engage/",
  "/decide/",
  "/s/",
  "/batch/",
  "/flags/",
  "/array/phc_token/config",
  "/array/phc_token/config.js",
  "/static/array.js",
  "/static/recorder.js",
  "/static/1.395.0/recorder.js",
  "/api/surveys/",
  "/api/early_access_features/",
  "/api/web_experiments/",
  "/api/product_tours/",
  "/api/conversations/v1/widget/tickets",
  "/api/conversations/v1/widget/messages/1/read",
  "/api/conversations/v1/widget/restore/request",
  "/api/projects/@current/feature_flags/key/remote_config",
  "/flags/definitions",
  "/i/v1/logs",
  "/i/v1/metrics",
  "/i/v1/ai/events",
];

describe("Cloudflare Access in front of OpenHawk", () => {
  const planned = plan(manifest.public);

  it("lets every public route through, none dropped", () => {
    expect(planned.dropped).toEqual([]);
    expect(planned.patterns.length).toBeLessThanOrEqual(
      MAX_OVERRIDES_PER_DESTINATION,
    );
  });

  it("spends one override per route, each slash variant counted", () => {
    expect(planned.patterns).toHaveLength(manifest.public.length);
    expect(planned.patterns).toContain("/e");
    expect(planned.patterns).toContain("/e/");
  });

  it("lets through every path the PostHog SDKs call", () => {
    for (const path of SDK_PATHS) {
      expect(letThrough(planned.patterns, path), path).toBe(true);
    }
  });

  it("keeps the app's pages behind the login", () => {
    expect(letThrough(planned.patterns, "/")).toBe(false);
    expect(letThrough(planned.patterns, "/settings")).toBe(false);
  });
});
