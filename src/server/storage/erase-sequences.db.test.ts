import { expect } from "@effect/vitest";
import { Array, Effect } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import { eraseScenes } from "../testing/erase-scenes.ts";
import { eraseWorld } from "../testing/erase-world.ts";
import { prng } from "../testing/identity-build-db-states.ts";

const ACTIONS_BETWEEN = 5;
const WEEKS_TO_FINISH = 5;

const shuffled = <Item>(items: readonly Item[], random: () => number) =>
  items
    .map((item) => ({ item, at: random() }))
    .toSorted((left, right) => left.at - right.at)
    .map(({ item }) => item);

onEachDatabase("any order of deletions, late events and failures", (it) => {
  it.effect.each(Array.range(1, 2))(
    "says completed only when it's true, and gets there (%i)",
    (seed) =>
      Effect.gen(function* () {
        const random = prng(seed);
        const world = yield* eraseWorld(random);
        const { model, story, check } = world;
        const left = (due: ReturnType<typeof model.due>) =>
          Effect.gen(function* () {
            return [
              ...due.pending(yield* world.completed),
              ...(yield* due.held),
            ];
          });
        const calm = Effect.gen(function* () {
          yield* world.withoutLeftFiles;
          const due = model.due();
          for (let count = 1; count <= WEEKS_TO_FINISH; count += 1) {
            yield* world.week;
            if ((yield* left(due)).length === 0) {
              return;
            }
          }
          expect(yield* left(due), story.join(", ")).toEqual([]);
        });
        const scenes = eraseScenes(world, calm);
        for (const [name, scene] of shuffled(Object.entries(scenes), random)) {
          for (let count = 0; count < ACTIONS_BETWEEN; count += 1) {
            yield* world.act;
          }
          yield* calm;
          story.push(name);
          const due = yield* scene;
          yield* check;
          if (due !== undefined) {
            expect(yield* left(due), story.join(", ")).toEqual([]);
          }
          yield* calm;
        }
      }),
    300_000,
  );
});
