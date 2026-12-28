import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { AFTER, BEFORE, CUTOFF, event, SECRET } from "./erase-lake.ts";
import { eraseModel } from "./erase-model.ts";
import { eventLake } from "./event-lake.ts";

const NONE = { missing: 0, repeated: 0, unknown: 0, changed: 0 };

describe("the model of the random test", () => {
  it.effect.each([
    { name: "of somebody else", kept: event("somebody") },
    { name: "sent after the deletion", kept: event(SECRET, AFTER) },
    { name: "of another project", kept: event(SECRET, BEFORE, 2) },
  ])("notices a lost event $name", ({ kept }) =>
    Effect.gen(function* () {
      const lake = eventLake();
      const model = eraseModel(lake);
      const deleted = event(SECRET);
      yield* lake.append([event("first")]);
      const before = lake.metadata();
      model.sent([deleted, kept]);
      model.deleted(
        { projectId: 1, distinctId: SECRET, at: Date.parse(CUTOFF) },
        ["erased"],
      );
      model.deletedProject(3, Date.parse(CUTOFF));
      yield* lake.append([deleted, kept]);
      expect((yield* model.lost).missing).toBe(0);
      lake.change(() => before);
      expect((yield* model.lost).missing).toBe(1);
    }),
  );

  it.effect("notices a file that the table lists twice", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const twice = Effect.map(lake.live, (files) => [...files, ...files]);
      const model = eraseModel({ ...lake, live: twice });
      const kept = event("somebody");
      model.sent([kept]);
      yield* lake.append([kept]);
      expect(yield* model.lost).toEqual({ ...NONE, repeated: 1 });
    }),
  );

  it.effect.each([
    { name: "with other properties", change: { properties: "{}" } },
    { name: "one microsecond later", change: { micros: 1n } },
  ])("notices an event that came back $name", ({ change }) =>
    Effect.gen(function* () {
      const lake = eventLake();
      const model = eraseModel(lake);
      const kept = event("somebody");
      const before = lake.metadata();
      model.sent([kept]);
      yield* lake.append([kept]);
      expect(yield* model.lost).toEqual(NONE);
      lake.change(() => before);
      yield* lake.append([{ ...kept, ...change }]);
      expect(yield* model.lost).toEqual({ ...NONE, changed: 1 });
    }),
  );
});
