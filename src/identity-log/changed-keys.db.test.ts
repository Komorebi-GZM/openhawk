import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { Fold } from "../fold/fold.ts";
import { changedPersonKeys } from "../server/storage/identity-log.ts";
import { onEachDatabase } from "../server/testing/databases.ts";
import { startWithMergedPeople } from "../server/testing/identity-lake.ts";

onEachDatabase("People listed from the change log", (it) => {
  it.effect("lists no kept person whose key is their own", () =>
    Effect.gen(function* () {
      yield* startWithMergedPeople;
      const before = yield* changedPersonKeys(1);
      expect(before).toContainEqual({
        distinctId: "a1",
        key: "d:u1",
        retired: [],
      });
      const fold = yield* Fold;
      yield* fold.apply({
        _tag: "DeletePersons",
        projectId: 1,
        target: { distinctIds: ["alone"] },
        flags: {
          deleteEvents: true,
          deleteRecordings: false,
          keepPerson: true,
        },
      });
      expect(yield* changedPersonKeys(1)).toEqual(before);
    }),
  );
});
