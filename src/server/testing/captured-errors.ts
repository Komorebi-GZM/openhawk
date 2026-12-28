import { Effect, Schema } from "effect";

import type { CaptureSymbols } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "./captured.ts";
import { addKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { addProject } from "./projects.ts";

type Json = Readonly<Record<string, unknown>>;

const KEY = "phx_captured_errors";
const TOKEN = "phc_captured_errors";

interface Sent {
  readonly event?: string;
  readonly person?: string;
  readonly timestamp?: string;
  readonly properties: Json;
}

const Found = Schema.Struct({
  results: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({
        id: Schema.String,
        name: Schema.NullOr(Schema.String),
        aggregations: Schema.Struct({
          occurrences: Schema.Finite,
          users: Schema.Finite,
        }),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
});

export const capturedErrors = (symbols?: CaptureSymbols) =>
  Effect.gen(function* () {
    yield* addProject(TOKEN);
    yield* addKey(KEY);
    const { call, fold } = yield* foldedApi(
      bucketReplayStore(memoryBucket()),
      symbols,
    );
    const ask = (path: string, body: Json, method: "POST" | "PATCH" = "POST") =>
      call(`/api/projects/1/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const read = (path: string) =>
      call(`/api/projects/1/${path}`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
    const send = (...events: readonly Sent[]) =>
      Effect.andThen(
        call("/batch/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            api_key: TOKEN,
            batch: events.map(
              ({ person = "ann", event = "$exception", ...sent }) => ({
                event,
                distinct_id: person,
                timestamp: sent.timestamp,
                properties: sent.properties,
              }),
            ),
          }),
        }),
        fold,
      );
    return {
      ask,
      read,
      send,
      capture: (...events: readonly Json[]) =>
        send(...events.map((properties) => ({ properties }))),
      search: (asked: Json = {}) =>
        Effect.gen(function* () {
          const { body } = yield* ask("error_tracking/query/issues/", {
            status: "all",
            ...asked,
          });
          return (yield* Schema.decodeUnknownEffect(Found)(body)).results;
        }),
      detail: (issueId: string) =>
        Effect.map(
          ask("error_tracking/query/issue/", { issueId }),
          ({ body }) => body,
        ),
    };
  });
