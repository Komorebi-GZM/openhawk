import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { QuerySlots, SlotsBusy } from "../../query-slots/query-slots.ts";
import { boundedLakeRead, boundedPersonQuery } from "./query-slots.ts";

it.live(
  "doesn't read events again when a person query is refused",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const read = Effect.andThen(
        Effect.sync(() => {
          reads += 1;
        }),
        boundedPersonQuery(1, Effect.void),
      );
      const refused = yield* Effect.flip(boundedLakeRead(1, "api", read));
      expect(refused).toMatchObject({ status: 429 });
      expect(reads).toBe(1);
    }).pipe(
      Effect.provideService(QuerySlots, {
        within: () => Effect.fail(new SlotsBusy({ full: "project" })),
        leased: (_lane, _projectId, work) => work,
      }),
    ),
  15_000,
);
