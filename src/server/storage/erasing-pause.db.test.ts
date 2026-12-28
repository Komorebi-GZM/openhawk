import { expect } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import {
  deletePerson,
  mixedDay,
  progress,
  settled,
  statusOf,
  step,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";

onEachDatabase("PAUSE_ERASING", (it) => {
  it.effect(
    "stops in the middle of a run while paused, and finishes later",
    () =>
      Effect.gen(function* () {
        const paused = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ PAUSE_ERASING: "true" }),
        );
        const lake = eventLake();
        const { kept, rows } = mixedDay();
        yield* lake.append(rows);
        yield* deletePerson();
        for (let steps = 0; steps < 3; steps += 1) {
          expect(yield* step(lake)).toBe("more");
        }
        const before = yield* progress;
        expect(before.run[0]?.["source_token"]).not.toBeNull();
        const calls = lake.calls();
        expect(yield* step(lake).pipe(paused)).toBe("idle");
        yield* lake.expire;
        expect(yield* step(lake).pipe(paused)).toBe("idle");
        expect(lake.calls()).toBe(calls);
        expect(yield* progress).toEqual(before);
        expect(yield* lake.uuids).toEqual(uuidsOf(rows));
        expect(yield* settled(lake)).toBe("waiting");
        expect(yield* lake.uuids).toEqual(uuidsOf(kept));
        yield* lake.expire;
        expect(yield* settled(lake)).toBe("idle");
        expect(yield* statusOf()).toEqual([true]);
      }),
  );
});
