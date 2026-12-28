import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { withGroupIndexes } from "./group-rows.ts";
import type { ProjectedEvent } from "./rows.ts";
import { toRows } from "./rows.ts";

const event = (
  name: string,
  properties: Record<string, unknown> = {},
): ProjectedEvent => ({
  fingerprint: null,
  token: "phc_a",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: name,
  distinctId: "user-1",
  properties,
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: "2026-12-07T12:00:00.000Z",
});

const identify = (type: unknown, key: unknown, set?: unknown): ProjectedEvent =>
  event("$groupidentify", {
    $group_type: type,
    $group_key: key,
    $group_set: set,
  });

describe("group rows", () => {
  it.effect(
    "collects each type once in first-use order, from $groups and $groupidentify",
    () =>
      Effect.gen(function* test() {
        expect(
          (yield* toRows(
            event("a", { $groups: { organization: "org-1", "": "x" } }),
          )).groupTypes,
        ).toEqual(["organization", ""]);
        const groups = { $groups: { organization: "org-1", team: "t-1" } };
        for (const [type, types] of [
          ["project", ["organization", "team", "project"]],
          ["team", ["organization", "team"]],
        ] as const) {
          const { properties } = identify(type, "key-1");
          expect(
            (yield* toRows(
              event("$groupidentify", { ...properties, ...groups }),
            )).groupTypes,
          ).toEqual(types);
        }
      }),
  );

  it.effect("takes the group and its $group_set from a $groupidentify", () =>
    Effect.gen(function* test() {
      expect(
        (yield* toRows(identify("org", "o1", { name: "A", plan: "free" })))
          .group,
      ).toEqual({
        type: "org",
        key: "o1",
        properties: { name: "A", plan: "free" },
      });
      expect((yield* toRows(identify("org", 42, null))).group).toEqual({
        type: "org",
        key: "42",
        properties: {},
      });
    }),
  );

  it.effect(
    "skips a group with no type or key, or an invalid $group_set, and keeps the event",
    () =>
      Effect.gen(function* test() {
        for (const skipped of [
          identify("org", "", { name: "A" }),
          identify(null, "o1", { name: "A" }),
          identify("org", "o1", ["not", "an", "object"]),
        ]) {
          const rows = yield* toRows(skipped);
          expect(rows.group).toBeUndefined();
          expect(rows.projectable).toBe(true);
        }
      }),
  );

  it.effect(
    "takes a $groupidentify without $group_set, as posthog.group() sends",
    () =>
      Effect.gen(function* test() {
        const rows = yield* toRows(
          event("$groupidentify", {
            $group_type: "organization",
            $group_key: "o1",
          }),
        );
        expect(rows.group).toEqual({
          type: "organization",
          key: "o1",
          properties: {},
        });
      }),
  );

  it.effect("ignores groups when the event processes no person", () =>
    Effect.gen(function* test() {
      for (const anonymous of [
        event("$groupidentify", {
          $group_type: "org",
          $group_key: "o1",
          $group_set: { name: "A" },
          $process_person_profile: false,
        }),
        event("a", {
          $process_person_profile: false,
          $groups: { org: "o1" },
        }),
      ]) {
        const rows = yield* toRows(anonymous);
        expect(rows.groupTypes).toEqual([]);
        expect(rows.group).toBeUndefined();
      }
    }),
  );

  it("adds $group_{index} for each resolved type", () => {
    const events = [
      {
        project_id: 1,
        properties: { $groups: { org: "o1", team: "t1" } },
        groups: { org: "o1", team: "t1" },
      },
      { project_id: 1, properties: {} },
    ];
    expect(withGroupIndexes(events, new Map([["1:org", 2]]))).toEqual([
      {
        project_id: 1,
        properties: { $groups: { org: "o1", team: "t1" }, $group_2: "o1" },
      },
      { project_id: 1, properties: {} },
    ]);
  });
});
