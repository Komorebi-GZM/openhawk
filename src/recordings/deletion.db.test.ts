import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { deletePersons } from "../server/api/person-deletion.ts";
import { deleteRecording } from "../server/api/recordings.ts";
import {
  bucketReplayStore,
  ReplayStore,
} from "../server/storage/replay-store.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { memoryBucket } from "../server/testing/memory-bucket.ts";
import { seedPerson } from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { seedRecording } from "../server/testing/recordings.ts";

onEachDatabase("Deleting recordings", (it) => {
  it.effect("erases their files and closes the queued erasures", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, { ids: ["ann"] });
      yield* seedRecording("first", { distinctId: "ann" });
      yield* seedRecording("second", { distinctId: "ann" });
      yield* seedRecording("other", { distinctId: "bob" });
      yield* deleteRecording(1, "first");
      const summary = yield* deletePersons(
        1,
        { distinctIds: ["ann"] },
        { deleteEvents: false, deleteRecordings: true, keepPerson: false },
      );
      expect(summary).toMatchObject({ persons_found: 1, persons_deleted: 1 });
      expect(
        yield* portableSql(`select session_id,
          case when erased_at is null then 'open' else 'closed' end as state
          from replay_erasures order by session_id`),
      ).toEqual([
        { session_id: "first", state: "closed" },
        { session_id: "second", state: "closed" },
      ]);
      expect(
        yield* portableSql("select session_id from session_recordings"),
      ).toEqual([{ session_id: "other" }]);
    }).pipe(
      Effect.provideService(ReplayStore, bucketReplayStore(memoryBucket())),
    ),
  );
});
