import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import {
  MeasuredD1,
  rowsReadBy,
  seedCrowd,
} from "../server/testing/d1-reads.ts";
import { personId } from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { Fold } from "./fold.ts";

const PEOPLE = 10_000;
const flags = { deleteEvents: true, deleteRecordings: true, keepPerson: false };

layer(MeasuredD1, { excludeTestServices: true, timeout: 60_000 })(
  "deleting one person among many on D1",
  (it) => {
    it.effect("reads only that person", () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* seedCrowd(PEOPLE);
        const fold = yield* Fold;
        for (const target of [
          { personIds: [personId(1)] },
          { distinctIds: ["bulk-2"] },
        ]) {
          const { value, read } = yield* rowsReadBy(
            fold.apply({ _tag: "DeletePersons", projectId: 1, target, flags }),
          );
          expect(value.found).toBe(1);
          expect(Math.max(...read)).toBeGreaterThan(0);
          expect(Math.max(...read)).toBeLessThan(100);
        }
      }),
    );
  },
);
