import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase } from "../server/testing/databases.ts";
import { at, later } from "../server/testing/fold-pages.ts";
import { block, foldRows, stored } from "../server/testing/fold-records.ts";
import { addProject } from "../server/testing/projects.ts";

onEachDatabase("A folded recording", (it) => {
  it.effect("remembers when the first block of a recording arrived", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const arrived = stored(
        "select session_id as id, first_received_at as at from session_recordings order by id",
      );
      yield* foldRows(null, 1, [
        block(1, "late", "ann", later),
        block(2, "retried", "ann", later),
        block(2, "retried", "ann", at),
      ]);
      expect(yield* arrived).toEqual([
        { id: "late", at: later },
        { id: "retried", at },
      ]);
      yield* foldRows(1, 2, [
        block(1, "late", "ann", at),
        block(3, "retried", "ann", later),
      ]);
      expect(yield* arrived).toEqual([
        { id: "late", at },
        { id: "retried", at },
      ]);
    }),
  );
});
