import { Effect } from "effect";

import { distinctIdOfKey } from "../../persons/person-key.ts";
import { Persons } from "../../persons/persons.ts";
import { personUuidWebCrypto } from "../storage/person-identity.ts";
import type { Compiled } from "./compile/index.ts";
import { NO_PERSON } from "./compile/person-ids.ts";
import { invalidQuery } from "./errors.ts";

export const personKeysOf = (projectId: number, ids: readonly string[]) =>
  Effect.gen(function* () {
    const keys = yield* (yield* Persons).keysOf(projectId, ids);
    const missing = ids.find((id) => !keys.has(id));
    return missing === undefined
      ? keys
      : yield* Effect.fail(
          invalidQuery(
            "person_not_found",
            `No person in this project has the ID ${missing}. A deleted person's events, and events sent without a person profile, can only be found by distinct_id.`,
          ),
        );
  });

type Rows = readonly (readonly unknown[])[];

export const withPersonIds = (
  projectId: number,
  { personColumns }: Pick<Compiled, "personColumns">,
  results: Rows,
) =>
  Effect.gen(function* () {
    const people = new Set(personColumns);
    if (people.size === 0) {
      return results;
    }
    const keys = new Set<string>();
    for (const row of results) {
      for (const index of people) {
        const key = row[index];
        if (typeof key === "string") {
          keys.add(key);
        }
      }
    }
    const ids = new Map<unknown, string>([["", NO_PERSON]]);
    for (const key of keys) {
      const distinctId = distinctIdOfKey(key);
      if (distinctId !== undefined) {
        ids.set(key, yield* personUuidWebCrypto(projectId, distinctId, 0));
      }
    }
    return results.map((row) =>
      row.map((value, index) =>
        people.has(index) ? (ids.get(value) ?? value) : value,
      ),
    );
  });
