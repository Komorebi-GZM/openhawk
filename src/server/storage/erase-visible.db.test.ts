import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import {
  SECRET,
  deletePerson,
  event,
  settled,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";

onEachDatabase("queries after an erasure", (it) => {
  it.effect("keeps the other events where queries by arrival time look", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const arrivals = [
        "2026-12-20T08:00:00.000Z",
        "2026-12-20T23:59:59.999Z",
        "2026-12-21T00:00:00.000Z",
        "2026-12-22T09:00:00.000Z",
      ];
      const kept = arrivals.map((ingestedAt, index) => ({
        ...event(`user-${index}`),
        ingestedAt,
      }));
      const erased = arrivals.map((ingestedAt) => ({
        ...event(SECRET),
        ingestedAt,
      }));
      yield* lake.append([...kept, ...erased]);
      yield* deletePerson();
      expect(yield* settled(lake)).toBe("waiting");
      const found = yield* Effect.forEach(
        ["2026-12-01T00:00:00.000Z", ...arrivals],
        (since) => lake.uuidsSince(since),
      );
      expect(found).toEqual(
        [0, 0, 1, 2, 3].map((first) => uuidsOf(kept.slice(first))),
      );
    }),
  );
});
