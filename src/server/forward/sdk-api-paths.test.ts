import { describe, expect, it } from "@effect/vitest";

import { calledBySdks } from "./sdk-api-paths.ts";

describe("calledBySdks", () => {
  it("names the API paths the PostHog SDKs call", () => {
    const sdkPaths = [
      "/api/surveys/",
      "/api/surveys",
      "/api/early_access_features/",
      "/api/web_experiments/",
      "/api/product_tours/",
      "/api/feature_flag/local_evaluation/",
      "/api/feature_flag/local_evaluation",
      "/api/push_subscriptions/",
      "/api/projects/@current/feature_flags/beta/remote_config",
      "/api/projects/@current/feature_flags/beta-x/remote_config/",
      "/api/conversations/v1/widget/message",
      "/api/conversations/v1/widget/messages/t1/read",
      "/api/messaging/send/email/",
      "/api/messaging/emails/m1/",
      "/api/projects/@current/messaging/preferences/",
      "/api/environments/@current/llm_prompts/name/support/",
    ];
    expect(sdkPaths.filter((path) => !calledBySdks(path))).toEqual([]);
  });

  it("reads a path of very many slashes in time", () => {
    expect(calledBySdks(`/api/surveys${"/".repeat(500_000)}x`)).toBe(false);
  });

  it("leaves every other API path with OpenHawk", () => {
    const openhawkPaths = [
      "/api/projects/1/query/",
      "/api/projects/@current/query/",
      "/api/projects/1/events/export/",
      "/api/projects/@current/feature_flags/",
      "/api/projects/@current/feature_flags/beta",
      "/api/projects/@current/feature_flags/a/b/remote_config",
      "/api/projects/1/feature_flags/beta/remote_config",
      "/api/surveys/1/",
      "/api/surveysx",
      "/api/personal_api_keys/",
      "/api/users/@me/",
      "/api/conversations/v1/tickets",
      "/api/messagingx/",
      "/api",
      "/api/",
    ];
    expect(openhawkPaths.filter((path) => calledBySdks(path))).toEqual([]);
  });
});
