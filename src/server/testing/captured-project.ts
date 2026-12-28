import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "./captured.ts";
import { addKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { addProject } from "./projects.ts";

const Results = Schema.Struct({ results: Schema.Array(Schema.Unknown) });
const resultsOf = Schema.decodeUnknownEffect(Results);
const decodePeople = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      distinct_ids: Schema.Array(Schema.String),
      properties: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

export interface Sent {
  readonly event: string;
  readonly distinct_id: string;
  readonly uuid?: string;
  readonly timestamp?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
}

export const capturedProject = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* addKey("phx_k");
  const { arrived, call, foldPage } = yield* foldedApi(
    bucketReplayStore(memoryBucket()),
  );
  const read = (path: string, body?: unknown) =>
    Effect.gen(function* () {
      const answer = yield* call(`/api/projects/1/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer phx_k" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
      return answer.body;
    });
  const capture = (...batch: readonly Sent[]) =>
    Effect.gen(function* () {
      const { status } = yield* call("/batch/", {
        method: "POST",
        body: JSON.stringify({ api_key: "phc_a", batch }),
      });
      expect(status).toBe(200);
      return yield* arrived;
    });
  const query = (body: object) =>
    Effect.map(
      Effect.flatMap(read("query/", { query: body }), resultsOf),
      ({ results }) => results,
    );
  return {
    capture,
    foldPage,
    query,
    read,
    send: (...batch: readonly Sent[]) =>
      Effect.flatMap(capture(...batch), foldPage),
    sql: (text: string) => query({ kind: "HogQLQuery", query: text }),
    people: Effect.gen(function* () {
      const { results } = yield* resultsOf(yield* read("persons/"));
      return (yield* decodePeople(results))
        .map(({ distinct_ids, properties }) => {
          const { $creator_event_uuid: _creator, ...rest } = properties;
          return { ids: distinct_ids.toSorted(), properties: rest };
        })
        .toSorted((left, right) =>
          String(left.ids).localeCompare(String(right.ids)),
        );
    }),
  };
});
