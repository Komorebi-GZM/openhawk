import { expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer, KEYS } from "../testing/admin-database.ts";
import type { Sent, TestResources } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";
import {
  hawkqlSyntax,
  sample,
  withSqlArchive,
} from "../testing/sql-archive.ts";
import type { DelayProbe } from "../testing/sql-archive.ts";
import { listed, signedIn } from "../testing/users.ts";

const replays = bucketReplayStore(memoryBucket());
export const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);
export const THREE_KEY = "phx_rls_three";
export const UNSEEDED_PROJECT = 3;
export const otherProject = (sql: string) =>
  hawkqlSyntax(sql).replaceAll(`"t1"."project_id" AS "_p0"`, `2 AS "_p0"`);

interface CallInit {
  readonly records?: readonly StreamRecord[];
  readonly control?: DelayProbe | "error";
  readonly rawBody?: string;
  readonly key?: string | null;
  readonly project?: number;
  readonly method?: Sent["method"];
  readonly deadlineMs?: number;
  readonly queryCache?: TestResources["queryCache"];
  readonly configured?: boolean;
  readonly transform?: (sql: string) => string;
}

export const call = (query: object | undefined, init: CallInit = {}) =>
  Effect.gen(function* request() {
    const project = init.project ?? 1;
    const method = init.method ?? "POST";
    const exchange = app.call(
      `/api/projects/${project}/query/`,
      {
        method,
        headers:
          init.key === null
            ? {}
            : { authorization: `Bearer ${init.key ?? KEYS[1]}` },
        ...(method === "GET"
          ? {}
          : {
              body:
                init.rawBody ??
                JSON.stringify({ query: { kind: "HogQLQuery", ...query } }),
            }),
      },
      {
        database: adminLayer,
        replays,
        ...(init.key === null ? { user: signedIn("alice", "member") } : {}),
        members: [listed("fixture-owner"), listed("alice", "member")],
        ...(init.deadlineMs === undefined
          ? {}
          : { deadlineMs: init.deadlineMs }),
        ...(init.queryCache === undefined
          ? {}
          : { queryCache: init.queryCache }),
      },
    );
    const answer = yield* init.configured === false
      ? exchange
      : withSqlArchive(
          exchange,
          init.records ?? [sample(1, 1), sample(2, 1)],
          init.control,
          init.transform,
        );
    return { status: answer.status, body: answer.body };
  });

const Result = Schema.Struct({
  columns: Schema.Array(Schema.String),
  types: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  results: Schema.Array(Schema.Array(Schema.Unknown)),
  hasMore: Schema.NullOr(Schema.Boolean),
  limit: Schema.NullOr(Schema.Finite),
  offset: Schema.NullOr(Schema.Finite),
  query: Schema.String,
});
export const decodeResult = Schema.decodeUnknownSync(Result);

const ApiError = Schema.Struct({
  type: Schema.String,
  code: Schema.String,
  detail: Schema.String,
  attr: Schema.NullOr(Schema.String),
});
const decodeError = Schema.decodeUnknownSync(ApiError);

export const select = (query: string, init: CallInit = {}) =>
  Effect.map(call({ query }, init), ({ status, body }) => {
    expect(status).toBe(200);
    return decodeResult(body);
  });

export const refused = (query: object | undefined, init: CallInit = {}) =>
  Effect.map(call(query, init), (response) => ({
    status: response.status,
    ...decodeError(response.body),
  }));
