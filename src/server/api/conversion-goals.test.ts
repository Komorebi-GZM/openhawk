import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { conversionGoals } from "./conversion-goals.ts";

it.effect("finds a repeated name among very many conversion goals", () =>
  Effect.gen(function* test() {
    const goals = Array.from({ length: 200_000 }, (_goal, index) => ({
      kind: "EventsNode",
      event: "signup",
      name: "signup",
      conversion_goal_id: String(index),
      conversion_goal_name: `goal ${Math.max(index, 1)}`,
      schema_map: {},
    }));
    const { detail } = yield* Effect.flip(conversionGoals("goals", goals));
    expect(detail).toBe(
      "Conversion goal names must be unique. Duplicate names: goal 1",
    );
  }),
);
