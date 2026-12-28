import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlError } from "effect/sql/SqlError";

import { postgresDatabase, requestPgLayer } from "../../db/database.ts";
import { StorageError } from "../ingest/event-sink.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { projectedSink } from "../testing/projected-stream.ts";
import { bucketReplayStore } from "./replay-store.ts";

describe("the projected stream fixture", () => {
  it.effect(
    "fails a write with StorageError when its database can't be set up",
    () =>
      Effect.gen(function* test() {
        const sink = projectedSink(
          postgresDatabase(requestPgLayer("not a database url")),
          bucketReplayStore(memoryBucket()),
        );
        const error = yield* Effect.flip(sink.write([]));
        expect(error).toBeInstanceOf(StorageError);
        expect(error.cause).toBeInstanceOf(SqlError);
      }),
  );
});
