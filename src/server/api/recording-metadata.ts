import { Effect, Option } from "effect";

import { Persons } from "../../persons/persons.ts";
import { Recordings } from "../../recordings/recordings.ts";
import { personUuid } from "../storage/person-identity.ts";
import type { PersonRecord } from "./persons.ts";
import { personsByDistinctId } from "./persons.ts";

export { uuid5 } from "../lib/uuid5.ts";

export const missingPerson = (
  projectId: number,
  distinctId: string,
  generation = 0,
) =>
  Effect.map(personUuid(projectId, distinctId, generation), (uuid) => ({
    id: null,
    name: null,
    distinct_ids: [distinctId],
    properties: {},
    created_at: null,
    uuid,
    last_seen_at: null,
  }));

export type RecordingPerson =
  | PersonRecord
  | Effect.Success<ReturnType<typeof missingPerson>>;

interface RecordingOwner {
  readonly sessionId: string;
  readonly distinctId: string;
}

export const recordingPeople = (
  projectId: number,
  recordings: readonly RecordingOwner[],
) =>
  Effect.gen(function* findRecordingPeople() {
    const unique = [
      ...new Set(recordings.map((recording) => recording.distinctId)),
    ];
    const found = yield* personsByDistinctId(projectId, unique);
    const generations = yield* (yield* Persons).generations(
      projectId,
      unique.filter((distinctId) => !found.has(distinctId)),
    );
    const kept = yield* (yield* Recordings).keptSessions(
      projectId,
      recordings.map((recording) => recording.sessionId),
    );
    const people = new Map<string, RecordingPerson>();
    for (const { sessionId, distinctId } of recordings) {
      const old = kept.get(sessionId);
      if (old === undefined) {
        continue;
      }
      const person =
        old === null
          ? (found.get(distinctId) ??
            (yield* missingPerson(
              projectId,
              distinctId,
              generations.get(distinctId) ?? 0,
            )))
          : yield* missingPerson(projectId, distinctId, old);
      people.set(sessionId, person);
    }
    return people;
  });

export const recordingPerson = Effect.fn("recordingPerson")(
  function* recordingPerson(
    projectId: number,
    distinctId: string,
    sessionId: string,
  ) {
    const people = yield* recordingPeople(projectId, [
      { sessionId, distinctId },
    ]);
    return Option.fromUndefinedOr(people.get(sessionId));
  },
);
