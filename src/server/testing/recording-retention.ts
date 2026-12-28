import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { ReplayStore } from "../storage/replay-store.ts";
import { enforceRetention } from "../storage/retention.ts";
import { SymbolStore, bucketSymbolStore } from "../storage/symbol-store.ts";
import { memoryBucket } from "./memory-bucket.ts";

export const checkLateCleanup = (
  replays: ReplayStore["Service"],
  objectsOf: (session: string) => readonly string[],
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const query = (text: string) => sql.unsafe(text);
    expect(
      yield* query(
        "select session_id from session_recording_blocks where session_id='late'",
      ),
    ).toEqual([]);
    if (objectsOf("late").length > 0) {
      expect(
        yield* query(
          "select session_id from replay_erasures where project_id=1 and session_id='late' and erased_at is null",
        ),
      ).toEqual([{ session_id: "late" }]);
    }
    yield* enforceRetention(new Date()).pipe(
      Effect.provideService(ReplayStore, replays),
      Effect.provideService(SymbolStore, bucketSymbolStore(memoryBucket())),
    );
    expect(objectsOf("late")).toEqual([]);
    expect(
      yield* query(
        "select session_id from replay_erasures where project_id=1 and session_id='late' and erased_at is not null",
      ),
    ).toEqual([{ session_id: "late" }]);
  });
