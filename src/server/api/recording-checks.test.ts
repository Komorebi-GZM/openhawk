import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  recordingLinkedFlag,
  recordingTriggerGroups,
} from "./recording-checks.ts";

const check = (value: unknown) =>
  recordingTriggerGroups("groups", value).pipe(
    Effect.match({
      onFailure: ({ detail }) => detail,
      onSuccess: () => "saved",
    }),
  );

const group = (conditions: unknown, rest: object = {}) => ({
  version: 2,
  groups: [{ id: "g", sampleRate: 1, conditions, ...rest }],
});

it.effect("saves the trigger groups PostHog saves", () =>
  Effect.gen(function* test() {
    const answers = yield* Effect.forEach(
      [
        null,
        { version: 2, groups: [], fallbackSampleRate: 0 },
        group({}, { minDurationMs: 30_000 }),
        group({
          matchType: "all",
          events: [
            "paid",
            {
              name: "left",
              properties: [
                {
                  key: "plan",
                  type: "person",
                  operator: "exact",
                  value: "pro",
                },
              ],
            },
          ],
          urls: [{ url: String.raw`https:\/\/shop\-a`, matching: "regex" }],
          flag: { id: "1", key: "beta", variant: "b" },
        }),
        group({ flag: "beta" }),
        group({ urls: [{ url: String.raw`\\q\d+\.html`, matching: "regex" }] }),
      ],
      check,
    );
    expect(answers).toEqual(Array.from({ length: 6 }, () => "saved"));
  }),
);

it.effect.each([" 123 ", "123", 123])(
  "saves the flag ID %j as a number, as PostHog does",
  (id) =>
    Effect.gen(function* test() {
      const saved = yield* recordingTriggerGroups(
        "groups",
        group({ matchType: "any", flag: { id, key: "beta", variant: "b" } }),
      );
      expect(saved).toEqual(
        group({
          matchType: "any",
          flag: { id: 123, key: "beta", variant: "b" },
        }),
      );
    }),
);

it.effect.each<readonly [unknown, string]>([
  [
    { version: 1, groups: [] },
    "Invalid version: 1. Only version 2 is supported.",
  ],
  [{ version: 2 }, "Missing required field: 'groups'."],
  [{ version: 2, groups: {} }, "Field 'groups' must be an array."],
  [
    { version: 2, groups: [{ id: "g", sampleRate: 1 }] },
    "Group 0: missing required field 'conditions'.",
  ],
  [
    group({}, { sampleRate: 2 }),
    "Group 0: invalid sampleRate '2'. Must be a number between 0 and 1.",
  ],
  [
    group({}, { minDurationMs: 30_001 }),
    "Group 0: 'minDurationMs' must be between 0 and 30000 (30 seconds). Got: 30001.",
  ],
  [
    group({ matchType: "some" }),
    "Group 0: invalid matchType 'some'. Must be 'any' or 'all'.",
  ],
  [group({ events: "paid" }), "Group 0: field 'events' must be an array."],
  [
    group({ events: ["paid", 1] }),
    "Group 0: event 1 must be a string or object with 'name'.",
  ],
  [
    group({
      events: [{ name: "a", properties: [{ key: "k", type: "group" }] }],
    }),
    "Group 0, event 'a': property 0 must have a 'type' field with value: event, person.",
  ],
  [
    group({ urls: [{ url: "(", matching: "regex" }] }),
    "Group 0: invalid regex pattern in URL: '('.",
  ],
  [
    group({ urls: [{ url: String.raw`\q*`, matching: "regex" }] }),
    String.raw`Group 0: invalid regex pattern in URL: '\q*'.`,
  ],
  [
    group({ flag: { id: 12.5, key: "beta" } }),
    "Group 0: flag 'id' must be an integer.",
  ],
  [
    group({ urls: [{ url: "/a", matching: "exact" }] }),
    "Group 0: URL matching must be 'regex'. Got: 'exact'.",
  ],
  [group({ flag: { id: 1 } }), "Group 0: flag object must have 'key' field."],
  [
    group({ properties: [{ key: "k", type: "event" }] }),
    "Group 0: property 0 must have a 'value' field.",
  ],
  [
    { version: 2, groups: [], fallbackSampleRate: 2 },
    "Invalid fallbackSampleRate: 2. Must be a number between 0 and 1.",
  ],
])("refuses what PostHog refuses: %j", ([value, detail]) =>
  Effect.gen(function* test() {
    expect(yield* check(value)).toBe(detail);
  }),
);

it.effect("refuses any linked flag and lets a saved one be cleared", () =>
  Effect.gen(function* test() {
    const refused = yield* Effect.flip(
      recordingLinkedFlag("session_recording_linked_flag", {
        id: 1,
        key: "beta",
      }),
    );
    expect(refused).toMatchObject({
      status: 400,
      attr: "session_recording_linked_flag",
    });
    expect(refused.detail).toContain("no feature flags");
    expect(
      yield* recordingLinkedFlag("session_recording_linked_flag", null),
    ).toBeNull();
  }),
);
