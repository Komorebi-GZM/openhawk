import { expect } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";

import { onEachDatabase } from "../server/testing/databases.ts";
import { event } from "../server/testing/fold-pages.ts";
import { foldRows, stored } from "../server/testing/fold-records.ts";
import { addProject } from "../server/testing/projects.ts";
import { Fold } from "./fold.ts";

const deleteAnn = Effect.flatMap(Fold, (fold) =>
  fold.apply({
    _tag: "DeletePersons",
    projectId: 1,
    target: { distinctIds: ["ann"] },
    flags: { deleteEvents: true, deleteRecordings: false, keepPerson: false },
  }),
);
const Cutoff = Schema.Tuple([
  Schema.Struct({ cutoff: Schema.Union([Schema.String, Schema.Date]) }),
]);
const cutoff = stored(
  "select cutoff_received_at as cutoff from basin_erasure where distinct_id = 'ann'",
).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Cutoff)),
  Effect.map(([row]) => new Date(row.cutoff).getTime()),
);

onEachDatabase("deleting a person again", (it) => {
  it.effect("covers an event sent again, although it made no person", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const copy = event(1, "visit", "ann");
      yield* foldRows(null, 1, [copy]);
      expect(yield* deleteAnn).toMatchObject({ found: 1 });
      const sentAgain = (yield* cutoff) + 1;
      yield* foldRows(1, 2, [
        { ...copy, received_at: new Date(sentAgain).toISOString() },
      ]);
      expect(yield* stored("select id from persons")).toEqual([]);
      while ((yield* Clock.currentTimeMillis) <= sentAgain) {
        yield* Effect.sleep("1 millis");
      }
      expect(yield* deleteAnn).toMatchObject({ found: 0 });
      expect(yield* cutoff).toBeGreaterThanOrEqual(sentAgain);
    }),
  );
});
