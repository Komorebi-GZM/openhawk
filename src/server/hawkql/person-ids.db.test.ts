import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { distinctIdKey } from "../../persons/person-key.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { personId, seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";
import { personKeysOf, withPersonIds } from "./person-ids.ts";

// uuid5("932979b4-65c3-4424-8467-0b66ec27bc22", "1:ada"), worked out in Python
const ADA = "af061de7-58aa-50ee-8f2c-8010440c77ef";
const OWN_UUID = "03050d3b-1f7d-5987-bf55-65c19f862ae6";
const OWN_UUID_PERSON = "24d38db5-8a84-56b0-be55-348faca37032";

const shown = (keys: readonly (string | null)[]) =>
  Effect.map(
    withPersonIds(
      1,
      { personColumns: [0] },
      keys.map((key) => [key, key]),
    ),
    (rows) => {
      expect(rows.map(([, untouched]) => untouched)).toEqual(keys);
      return rows.map(([id]) => id);
    },
  );

onEachDatabase("person IDs in HawkQL", (it) => {
  it.effect("turns stored keys into the IDs people see", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      expect(yield* shown(["d:ada", null, "d:ada", ""])).toEqual([
        ADA,
        null,
        ADA,
        "00000000-0000-0000-0000-000000000000",
      ]);
    }),
  );

  it.effect("tells a person's ID from a customer's own UUID", () =>
    Effect.gen(function* () {
      expect(yield* shown([OWN_UUID, distinctIdKey(OWN_UUID)])).toEqual([
        OWN_UUID,
        OWN_UUID_PERSON,
      ]);
    }),
  );

  it.effect("finds the key of a person in this project only", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* seedPerson(1, { ids: ["ada", "ada@work"] });
      yield* seedPerson(2, { ids: ["back"], generation: 1 });
      yield* seedPerson(3, { project: 2 });
      expect([...(yield* personKeysOf(1, [personId(1), personId(2)]))]).toEqual(
        expect.arrayContaining([
          [personId(1), "d:ada"],
          [personId(2), personId(2)],
        ]),
      );
      const missing = yield* Effect.flip(personKeysOf(1, [personId(3)]));
      expect(missing).toMatchObject({ status: 400, code: "person_not_found" });
    }),
  );
});
