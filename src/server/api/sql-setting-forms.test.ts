import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { settingsProblem } from "./query-settings.ts";
import type { HogQLQuery } from "./request-bodies.ts";

type Setting = Omit<HogQLQuery, "kind" | "query">;

const problemWith = (setting: Setting) =>
  settingsProblem(
    {
      query: {
        kind: "HogQLQuery",
        query: "select count() from events",
        ...setting,
      },
    },
    "UTC",
  );

const BOT = {
  id: "bot",
  name: "Load test",
  combiner: "AND",
  items: [{ id: "one", key: "$lib", matcher: "exact", pattern: "k6" }],
};
const CHANNEL = {
  id: "channel",
  channel_type: "Partners",
  combiner: "OR",
  items: [
    { id: "one", key: "utm_source", op: "exact", value: ["partner"] },
    { id: "two", key: "url", op: "is_set" },
  ],
};

// https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/schema.py#L36877-L36940
describe("the settings of a SQL query that don't change its answer", () => {
  it.effect.each<Setting>([
    { variables: null, response: null, tags: null, version: null },
    { variables: { plan: { variableId: "0193", code_name: "plan" } } },
    {
      variables: {
        plan: {
          variableId: "0193",
          code_name: "plan",
          value: [1, "pro"],
          isNull: null,
        },
      },
    },
    { modifiers: { customBotDefinitions: [BOT] } },
    { modifiers: { customChannelTypeRules: [CHANNEL] } },
    { modifiers: { customBotDefinitions: [], customChannelTypeRules: null } },
    { modifiers: { cookielessTrafficIsRegular: "true", timings: 1 } },
    { version: "1.5", explain: false, name: "Signups" },
    { version: "1_000." },
    { filters: { interval: "week", compareFilter: { compare: true } } },
    { filters: { dateRange: { daysOfWeek: [1, "7"] } } },
    { filters: { breakdownFilter: { breakdown: ["$os", 1] } } },
  ])("are taken in a form that PostHog takes: %j", (setting) =>
    Effect.gen(function* test() {
      expect(yield* problemWith(setting)).toBeUndefined();
    }),
  );

  it.effect.each<readonly [string, Setting]>([
    ["variables", { variables: { plan: { variableId: "0193" } } }],
    ["variables", { variables: [] }],
    ["modifiers", { modifiers: { cookielessTrafficIsRegular: "sometimes" } }],
    ["modifiers", { modifiers: { customBotDefinitions: "k6" } }],
    ["modifiers", { modifiers: { customBotDefinitions: [{ id: "bot" }] } }],
    [
      "modifiers",
      {
        modifiers: { customChannelTypeRules: [{ ...CHANNEL, combiner: "X" }] },
      },
    ],
    [
      "modifiers",
      { modifiers: { customChannelTypeRules: [{ ...CHANNEL, more: true }] } },
    ],
    ["modifiers", { modifiers: { inCohortVia: "join" } }],
    ["modifiers", { modifiers: { convertToProjectTimezone: "sometimes" } }],
    ["modifiers", { modifiers: { sessionTableVersion: [] } }],
    ["modifiers", { modifiers: { convertToProjectTimezon: null } }],
    ["connectionId", { connectionId: false }],
    ["explain", { explain: "maybe" }],
    ["name", { name: 5 }],
    ["response", { response: "none" }],
    ["tags", { tags: { product: "sql" } }],
    ["version", { version: "latest" }],
    ["version", { version: `${"1".repeat(1_000_000)}x` }],
    ["filters", { filters: { interval: "decade" } }],
    ["filters", { filters: { compareFilter: { compare: "maybe" } } }],
    ["filters", { filters: { breakdownFilter: { breakdown_type: "plan" } } }],
    ["filters", { filters: { properties: ["plan"] } }],
    ["filters", { filters: { dateRange: { daysOfWeek: [8] } } }],
  ])(
    "are refused in a form that PostHog refuses: %s in %j",
    ([attr, setting]) =>
      Effect.gen(function* test() {
        expect(yield* problemWith(setting)).toMatchObject({
          code: "invalid_input",
          attr,
        });
      }),
  );
});
